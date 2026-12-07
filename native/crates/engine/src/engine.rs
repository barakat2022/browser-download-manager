//! Engine facade: the operations the native host exposes to the extension
//! (PRD 9.3, section 8).
//!
//! The handoff is transactional: `prepare` inserts a durable job in the
//! `prepared` state without touching the browser item, and `commit` starts
//! the transfer after the extension has cancelled that item. A job that was
//! prepared but never committed can be discarded safely.

use crate::config::{Settings, MAX_GLOBAL_WORKERS, MIN_SEGMENT_BYTES};
use crate::crypto;
use crate::error::{EngineError, EngineResult};
use crate::filename::{
    filename_from_content_disposition, filename_from_url_path, resolve_destination,
    sanitize_filename, CollisionPolicy,
};
use crate::http::{origin_of, HttpEngine, OriginCookies, RequestContext};
use crate::repo::{now_unix, InsertOutcome, Job, JobState, Repository, SegmentRow};
use crate::segments::{partition, Segment};
use crate::transfer::{self, Control, Plan, Progress, TransferDeps};
use crate::url_policy::{self, UrlMode};
use protocol::ReasonCode;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex, RwLock, Semaphore};
use url::Url;

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CookieGrant {
    pub origin: String,
    pub pairs: Vec<(String, String)>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PrepareRequest {
    pub url: String,
    pub handoff_key: Option<String>,
    /// `automatic` or `manual`; anything else is rejected.
    pub mode: Option<String>,
    pub filename: Option<String>,
    /// Manual mode only; an absolute directory chosen by the user.
    pub destination_dir: Option<String>,
    pub allow_private_manual: bool,
    /// Site-scoped consent for this exact origin (memory only).
    pub cookies: Option<CookieGrant>,
    /// Automatic handoffs whose originating request was never observed
    /// (cache-served save, expired correlation window). The probe backstop
    /// in `prepare` refuses HTML answers for these.
    pub unverified_method: Option<bool>,
}

impl PrepareRequest {
    fn url_mode(&self) -> EngineResult<UrlMode> {
        match self.mode.as_deref().unwrap_or("automatic") {
            "automatic" => Ok(UrlMode::Automatic),
            "manual" => Ok(UrlMode::Manual),
            other => Err(EngineError::protocol(format!("unknown mode {other:?}"))),
        }
    }
}

struct Handle {
    control: Control,
}

pub struct Engine {
    http: Arc<HttpEngine>,
    /// Shared ceiling on in-flight range requests across every job.
    budget: Arc<Semaphore>,
    repo: Arc<Mutex<Repository>>,
    settings: Arc<RwLock<Settings>>,
    handles: Arc<Mutex<HashMap<String, Handle>>>,
    progress: mpsc::Sender<Progress>,
    db_path: PathBuf,
}

impl Engine {
    pub async fn new(db_path: &Path, progress: mpsc::Sender<Progress>) -> EngineResult<Self> {
        let http = Arc::new(HttpEngine::new()?);
        let budget = Arc::new(Semaphore::new(MAX_GLOBAL_WORKERS));
        let repo = Repository::open(db_path)?;
        let settings = repo.load_settings()?.sanitize().settings;
        Ok(Engine {
            http,
            budget,
            repo: Arc::new(Mutex::new(repo)),
            settings: Arc::new(RwLock::new(settings)),
            handles: Arc::new(Mutex::new(HashMap::new())),
            progress,
            db_path: db_path.to_path_buf(),
        })
    }

    /// Cheap diagnostics that never contain URLs or cookie values.
    pub async fn status(&self) -> Value {
        let jobs = {
            let repo = self.repo.lock().await;
            repo.jobs().unwrap_or_default()
        };
        let active = jobs.iter().filter(|j| j.state.is_active()).count();
        let failed = jobs.iter().filter(|j| j.state == JobState::Failed).count();
        let completed = jobs
            .iter()
            .filter(|j| j.state == JobState::Completed)
            .count();
        json!({
            "engineVersion": ENGINE_VERSION,
            "protocolVersion": protocol::PROTOCOL_VERSION,
            "active": active,
            "failed": failed,
            "completed": completed,
            "jobs": jobs.len(),
            "statePath": self.db_path.to_string_lossy(),
        })
    }

    async fn settings_snapshot(&self) -> Settings {
        self.settings.read().await.clone()
    }

    pub async fn settings(&self) -> Value {
        let settings = self.settings_snapshot().await;
        json!({ "settings": settings })
    }

    pub async fn update_settings(&self, payload: Value) -> EngineResult<Value> {
        let incoming: Settings =
            serde_json::from_value(payload.get("settings").cloned().unwrap_or(payload.clone()))
                .map_err(|e| EngineError::protocol(format!("invalid settings payload: {e}")))?;
        let sanitized = incoming.sanitize();
        {
            let mut repo = self.repo.lock().await;
            repo.save_settings(&sanitized.settings)?;
        }
        *self.settings.write().await = sanitized.settings.clone();
        Ok(json!({
            "settings": sanitized.settings,
            "adjustments": sanitized.adjustments,
        }))
    }

    /// Validates, probes and durably records a job without starting it.
    pub async fn prepare(&self, request: PrepareRequest) -> EngineResult<Value> {
        let mode = request.url_mode()?;
        let settings = self.settings_snapshot().await;
        let allow_private = request.allow_private_manual
            && settings.allow_private_network_manual
            && mode == UrlMode::Manual;

        // 1. URL syntax, scheme, credentials and literal addresses.
        let accepted = url_policy::parse_url(&request.url)?;
        url_policy::check_literal_address(&accepted, mode, allow_private)?;
        if accepted.literal_ip.is_none() {
            let host = accepted.host.clone();
            let port = accepted.port;
            let addresses =
                tokio::task::spawn_blocking(move || url_policy::resolve_host(&host, port))
                    .await
                    .map_err(|e| {
                        EngineError::new(
                            ReasonCode::NetworkOffline,
                            format!("DNS lookup failed: {e}"),
                        )
                    })?
                    .map_err(|_| {
                        EngineError::new(
                            ReasonCode::NetworkOffline,
                            "the host name did not resolve",
                        )
                    })?;
            url_policy::check_resolved(&accepted, &addresses, mode, allow_private)?;
        }

        // 2. Optional site-scoped cookies, only for the exact origin.
        let cookies = match request.cookies.as_ref() {
            Some(grant) => {
                let granted_origin = grant.origin.trim();
                if granted_origin != origin_of(&accepted.url) {
                    return Err(EngineError::new(
                        ReasonCode::AuthNotGranted,
                        "cookie consent does not match the download origin",
                    ));
                }
                Some(OriginCookies::new(&accepted.url, grant.pairs.clone()))
            }
            None => None,
        };
        let ctx = RequestContext {
            mode,
            allow_private_manual: allow_private,
            cookies,
        };

        // 3. Preflight (Range: bytes=0-0).
        let (final_url, facts) = self.http.probe(&accepted.url, &ctx).await?;
        let Some(total) = facts.total_bytes else {
            return Err(EngineError::new(
                ReasonCode::RangeUnsupported,
                "the server did not report the file size",
            ));
        };

        // An unverified automatic handoff (its originating request was never
        // observed: cache-served save, expired correlation window) must not
        // silently capture an HTML answer — that is what a POST-only form
        // endpoint returns to a GET. Real files (media, images, archives)
        // answer with their own media type or a disposition filename.
        if mode == UrlMode::Automatic && request.unverified_method.unwrap_or(false) {
            let candidate = facts
                .filename
                .clone()
                .unwrap_or_else(|| suggested_filename(&accepted.url));
            if unverified_html_rejected(facts.mime_type.as_deref(), &candidate) {
                return Err(EngineError::new(
                    ReasonCode::HttpStatus,
                    "the server answered HTML for an unverified download; leaving it in the browser",
                ));
            }
        }

        // Ranges are used only with a usable validator: without one, a resumed
        // offset could silently splice two versions of the file together.
        // Everything else — no range support, no strong validator, or below
        // the segmentation threshold — still transfers through the engine as
        // one plain stream (restarting from zero if interrupted), in manual
        // and automatic mode alike. The browser item is cancelled only after
        // this prepare has durably accepted the job, so a server that cannot
        // be probed at all still falls back to the browser safely.
        let use_ranges = use_ranges(facts.range_supported, facts.validator.usable());
        let segmented = use_ranges && total >= settings.multi_connection_threshold_bytes;

        // 4. Filename and destination, always inside a validated directory.
        let dir = self.destination_dir(request.destination_dir.as_deref(), &settings)?;
        let suggested = request
            .filename
            .clone()
            .filter(|f| !f.trim().is_empty())
            .or_else(|| facts.filename.clone())
            .or_else(|| {
                accepted
                    .url
                    .path_segments()
                    .and_then(|mut segments| segments.next_back().map(str::to_string))
            })
            .or_else(|| filename_from_url_path(accepted.url.path()))
            .unwrap_or_else(|| "download".to_string());
        let filename = sanitize_filename(&suggested, "download");
        let destination = resolve_destination(&dir, &filename, CollisionPolicy::AutoRename)?;
        let temp_path = destination.with_extension(format!(
            "{}part",
            destination
                .extension()
                .map(|e| format!("{}.", e.to_string_lossy()))
                .unwrap_or_default()
        ));

        // 5. Plan. A zero-byte file has no segments at all: a one-byte plan
        // would make the transfer expect a byte the server never sends.
        let workers = if segmented {
            settings.worker_count_for(total)
        } else {
            1
        };
        // Persist more segments than workers when the file is large enough:
        // the transfer layer lets a fast connection steal the next range.
        let segment_count = if segmented {
            settings.segment_count_for(total)
        } else {
            workers
        };
        let plans: Vec<Segment> = if total == 0 {
            Vec::new()
        } else {
            partition(total, segment_count.max(1))
        };
        let job_id = uuid_id();
        let ciphertext = crypto::protect(request.url.as_bytes()).ok();
        let final_ciphertext = if final_url != accepted.url {
            crypto::protect(final_url.as_str().as_bytes()).ok()
        } else {
            None
        };

        let job = Job {
            id: job_id.clone(),
            handoff_key: request.handoff_key.clone(),
            filename: destination
                .file_name()
                .map(|f| f.to_string_lossy().to_string())
                .unwrap_or(filename),
            destination_path: destination.clone(),
            temp_path: temp_path.clone(),
            final_origin: origin_of(&final_url),
            source_url_ciphertext: ciphertext,
            final_url_ciphertext: final_ciphertext,
            expected_size: Some(total),
            mime_type: facts.mime_type.clone(),
            validator_kind: facts.validator.kind.as_str().to_string(),
            etag: facts.validator.etag.clone(),
            last_modified: facts.validator.last_modified.clone(),
            range_supported: use_ranges,
            connection_limit: workers,
            state: JobState::Prepared,
            bytes_committed: 0,
            retry_count: 0,
            last_error_code: None,
            sha256: None,
            created_at: now_unix(),
            updated_at: now_unix(),
            completed_at: None,
        };
        let rows: Vec<SegmentRow> = plans
            .iter()
            .map(|segment| SegmentRow {
                segment_index: segment.index,
                start_byte: segment.start,
                end_byte: segment.end,
                committed_bytes: 0,
                state: "pending".to_string(),
                retry_count: 0,
            })
            .collect();

        let outcome = {
            let mut repo = self.repo.lock().await;
            repo.insert_prepared(&job, &rows)?
        };

        let effective = match outcome {
            InsertOutcome::Created(id) => id,
            InsertOutcome::Existing(id) => id,
        };
        let stored = {
            let repo = self.repo.lock().await;
            repo.job(&effective)?
        };
        stored
            .map(|job| job_payload(&job))
            .ok_or_else(|| EngineError::protocol("the prepared job disappeared from the database"))
    }

    fn destination_dir(
        &self,
        requested: Option<&str>,
        settings: &Settings,
    ) -> EngineResult<PathBuf> {
        if let Some(raw) = requested.filter(|r| !r.trim().is_empty()) {
            let dir = PathBuf::from(raw);
            if !dir.is_absolute() {
                return Err(EngineError::path_rejected(
                    "the destination directory must be absolute",
                ));
            }
            if !dir.is_dir() {
                return Err(EngineError::path_rejected(
                    "the destination directory does not exist",
                ));
            }
            return Ok(dir);
        }
        let dir = settings.download_dir.clone();
        std::fs::create_dir_all(&dir).map_err(|e| {
            EngineError::new(
                ReasonCode::FileAccessDenied,
                format!("cannot create the download directory: {e}"),
            )
        })?;
        Ok(dir)
    }

    /// The address policy a stored job runs with.
    ///
    /// The mode is not stored as a column: an automatic handoff always carries
    /// the browser download id as `handoff_key`, and a manual job never does.
    /// Automatic jobs therefore keep the strict automatic policy, which refuses
    /// non-public addresses, while a manual job may use the user's explicit
    /// private-network opt-in. A manual job that unexpectedly carries a handoff
    /// key is treated as automatic, so the fallback direction is stricter.
    fn job_context(&self, job: &Job, settings: &Settings) -> RequestContext {
        if job.handoff_key.is_some() {
            RequestContext::automatic()
        } else {
            RequestContext::manual(settings.allow_private_network_manual)
        }
    }

    /// Starts (or restarts) a prepared or paused job.
    pub async fn commit(&self, job_id: &str) -> EngineResult<Value> {
        let job = self.load_job(job_id).await?;
        let segments = {
            let repo = self.repo.lock().await;
            repo.segments(job_id)?
        };
        let url = self.job_url(&job)?;
        let ctx = self.job_context(&job, &self.settings_snapshot().await);
        let validator = validator_of(&job);
        let plans: Vec<Plan> = segments
            .iter()
            .map(|s| Plan {
                index: s.segment_index,
                start: s.start_byte,
                end: s.end_byte,
                committed: s.start_byte + s.committed_bytes,
                written: s.committed_bytes,
            })
            .collect();
        let state = self
            .spawn_transfer(job.clone(), url, validator, ctx, plans)
            .await?;
        Ok(json!({ "jobId": job_id, "state": state.as_str() }))
    }

    async fn spawn_transfer(
        &self,
        job: Job,
        url: Url,
        validator: crate::validate::Validator,
        ctx: RequestContext,
        plans: Vec<Plan>,
    ) -> EngineResult<JobState> {
        let total = job
            .expected_size
            .ok_or_else(|| EngineError::protocol("the job has no expected size"))?;
        let control = Control::new();
        {
            let mut handles = self.handles.lock().await;
            handles.insert(
                job.id.clone(),
                Handle {
                    control: control.clone(),
                },
            );
        }
        let deps = TransferDeps {
            http: self.http.clone(),
            budget: self.budget.clone(),
            repo: self.repo.clone(),
            settings: self.settings_snapshot().await,
            progress: self.progress.clone(),
        };
        let run_job = transfer::RunJob {
            job_id: job.id.clone(),
            url,
            connections: job.connection_limit,
            total_bytes: total,
            validator,
            range_supported: job.range_supported,
            ctx,
            plans,
            temp_path: job.temp_path.clone(),
            destination: job.destination_path.clone(),
        };
        // Mark the job queued *before* the transfer task starts. A small file
        // finishes in a few milliseconds, and a later write of "queued" would
        // overwrite its terminal state, leaving a completed download stuck in
        // the queue forever.
        self.set_state(&job.id, JobState::Queued, None).await?;

        let repo = self.repo.clone();
        let progress = self.progress.clone();
        let job_id = job.id.clone();
        let handles_key = job.id.clone();
        let handles = self.handles.clone();
        tokio::spawn(async move {
            let result = transfer::run(deps, run_job, control.clone()).await;
            let (state, reason) = match &result {
                Ok(JobState::Completed) => (JobState::Completed, None),
                Ok(_) => (JobState::Paused, None),
                Err(error) => (JobState::Failed, Some(error.code)),
            };
            let mut final_bytes = total;
            {
                let mut repo = repo.lock().await;
                if state != JobState::Completed {
                    let _ = repo.set_state(&job_id, state, reason);
                }
                if let Ok(Some(stored)) = repo.job(&job_id) {
                    final_bytes = stored.bytes_committed;
                }
            }
            // The terminal event must carry the real byte count: a zero here
            // made the dashboard show an empty bar for a finished download.
            let _ = progress
                .send(Progress {
                    job_id: job_id.clone(),
                    state,
                    bytes: final_bytes,
                    total: Some(total),
                    speed_bps: 0,
                    connections: 0,
                    reason,
                })
                .await;
            let mut guard = handles.lock().await;
            guard.remove(&handles_key);
        });
        Ok(JobState::Queued)
    }

    pub async fn pause(&self, job_id: &str) -> EngineResult<Value> {
        let job = self.load_job(job_id).await?;
        {
            let handles = self.handles.lock().await;
            if let Some(handle) = handles.get(job_id) {
                handle.control.pause();
            }
        }
        if !job.state.is_active() {
            return Err(EngineError::protocol("the job is not running"));
        }
        self.set_state(job_id, JobState::Paused, None).await?;
        Ok(json!({ "jobId": job_id, "state": "paused" }))
    }

    pub async fn resume(&self, job_id: &str, cookies: Option<CookieGrant>) -> EngineResult<Value> {
        let job = self.load_job(job_id).await?;
        let running = {
            let handles = self.handles.lock().await;
            handles.get(job_id).map(|h| h.control.clone())
        };
        if let Some(control) = running {
            control.resume();
            self.set_state(job_id, JobState::Retrying, None).await?;
            return Ok(json!({ "jobId": job_id, "state": "running" }));
        }
        if job.state == JobState::Completed {
            return Err(EngineError::protocol("the job is already complete"));
        }
        let url = self.job_url(&job)?;
        // A single-stream job has no offsets: resuming it means starting the
        // whole file again, so its partial bytes are discarded instead of
        // being appended to.
        if !job.range_supported {
            let mut repo = self.repo.lock().await;
            repo.reset_segments(job_id)?;
            drop(repo);
            let _ = std::fs::remove_file(&job.temp_path);
        }
        // A resume is a new set of connections, so the address policy runs
        // again with the same rules the job was created under.
        let base = self.job_context(&job, &self.settings_snapshot().await);
        let ctx = match cookies {
            Some(grant) if grant.origin == origin_of(&url) => RequestContext {
                mode: UrlMode::Manual,
                allow_private_manual: base.allow_private_manual,
                cookies: Some(OriginCookies::new(&url, grant.pairs)),
            },
            _ => base,
        };
        let segments = {
            let repo = self.repo.lock().await;
            repo.segments(job_id)?
        };
        let plans: Vec<Plan> = segments
            .iter()
            .map(|s| Plan {
                index: s.segment_index,
                start: s.start_byte,
                end: s.end_byte,
                committed: s.start_byte + s.committed_bytes,
                written: s.committed_bytes,
            })
            .collect();
        let state = self
            .spawn_transfer(job.clone(), url, validator_of(&job), ctx, plans)
            .await?;
        Ok(json!({ "jobId": job_id, "state": state.as_str() }))
    }

    pub async fn retry(&self, job_id: &str) -> EngineResult<Value> {
        let job = self.load_job(job_id).await?;
        if job.state != JobState::Failed && job.state != JobState::Paused {
            return Err(EngineError::protocol(
                "only a failed or paused job can be retried",
            ));
        }
        self.set_state(job_id, JobState::Queued, None).await?;
        self.resume(job_id, None).await
    }

    pub async fn cancel(&self, job_id: &str) -> EngineResult<Value> {
        let job = self.load_job(job_id).await?;
        {
            let handles = self.handles.lock().await;
            if let Some(handle) = handles.get(job_id) {
                handle.control.cancel();
            }
        }
        let _ = std::fs::remove_file(&job.temp_path);
        self.set_state(job_id, JobState::Cancelled, None).await?;
        Ok(json!({ "jobId": job_id, "state": "cancelled" }))
    }

    pub async fn list(&self) -> EngineResult<Value> {
        let jobs = {
            let repo = self.repo.lock().await;
            repo.jobs()?
        };
        Ok(json!({ "jobs": jobs.iter().map(job_payload).collect::<Vec<_>>() }))
    }

    /// Opens a completed file in its default application, or reveals it in the
    /// file manager. The path comes from the durable job, never from the caller,
    /// and a job that is not finished cannot be opened.
    pub async fn reveal(&self, job_id: &str, select: bool) -> EngineResult<Value> {
        let job = self.load_job(job_id).await?;
        if job.state != JobState::Completed {
            return Err(EngineError::protocol("only a completed file can be opened"));
        }
        if !job.destination_path.is_file() {
            return Err(EngineError::new(
                ReasonCode::FileAccessDenied,
                "the downloaded file is missing",
            ));
        }
        spawn_file_action(&job.destination_path, select)?;
        Ok(json!({ "jobId": job_id, "shown": select }))
    }

    /// Removes a job from the list. Deleting the file is a separate, explicit
    /// request (PRD UI-005).
    pub async fn remove(&self, job_id: &str, delete_file: bool) -> EngineResult<Value> {
        let job = self.load_job(job_id).await?;
        {
            let handles = self.handles.lock().await;
            if let Some(handle) = handles.get(job_id) {
                handle.control.cancel();
            }
        }
        let file_removed = if delete_file {
            let target = if job.destination_path.exists() {
                Some(job.destination_path.clone())
            } else {
                None
            };
            match target {
                Some(path) => std::fs::remove_file(&path).is_ok(),
                None => false,
            }
        } else {
            false
        };
        let _ = std::fs::remove_file(&job.temp_path);
        {
            let mut repo = self.repo.lock().await;
            repo.remove(job_id)?;
        }
        Ok(json!({ "jobId": job_id, "removed": true, "fileDeleted": file_removed }))
    }

    async fn load_job(&self, job_id: &str) -> EngineResult<Job> {
        let found = {
            let repo = self.repo.lock().await;
            repo.job(job_id)?
        };
        found.ok_or_else(|| EngineError::protocol("no job with that id"))
    }

    async fn set_state(
        &self,
        job_id: &str,
        state: JobState,
        reason: Option<ReasonCode>,
    ) -> EngineResult<()> {
        let mut repo = self.repo.lock().await;
        repo.set_state(job_id, state, reason)
    }

    /// Decrypts the stored URL. A missing ciphertext means the job was created
    /// on a system where DPAPI was unavailable; the user must re-add it.
    fn job_url(&self, job: &Job) -> EngineResult<Url> {
        let cipher = job.source_url_ciphertext.as_ref().ok_or_else(|| {
            EngineError::new(
                ReasonCode::AuthRequired,
                "the stored URL cannot be recovered; add the download again",
            )
        })?;
        let plain = crypto::unprotect(cipher)?;
        let text = String::from_utf8(plain)
            .map_err(|_| EngineError::protocol("the stored URL is not valid UTF-8"))?;
        Url::parse(&text).map_err(|_| EngineError::protocol("the stored URL is not valid"))
    }
}

fn validator_of(job: &Job) -> crate::validate::Validator {
    let kind = match job.validator_kind.as_str() {
        "etag" => crate::validate::ValidatorKind::StrongEtag,
        "last-modified" => crate::validate::ValidatorKind::LastModified,
        "weak-etag" => crate::validate::ValidatorKind::WeakEtag,
        _ => crate::validate::ValidatorKind::None,
    };
    let if_range = match kind {
        crate::validate::ValidatorKind::StrongEtag => job.etag.clone(),
        crate::validate::ValidatorKind::LastModified => job.last_modified.clone(),
        _ => None,
    };
    crate::validate::Validator {
        kind,
        if_range,
        etag: job.etag.clone(),
        last_modified: job.last_modified.clone(),
    }
}

fn job_payload(job: &Job) -> Value {
    json!({
        "jobId": job.id,
        "filename": job.filename,
        "destinationPath": job.destination_path.to_string_lossy(),
        "size": job.expected_size,
        "mimeType": job.mime_type,
        "origin": job.final_origin,
        "state": job.state.as_str(),
        "bytesCommitted": job.bytes_committed,
        "rangeSupported": job.range_supported,
        "validatorKind": job.validator_kind,
        "connections": job.connection_limit,
        "resumable": job.resumable_after_restart(),
        "retryCount": job.retry_count,
        "lastErrorCode": job.last_error_code,
        "sha256": job.sha256,
        "createdAt": job.created_at,
        "updatedAt": job.updated_at,
        "completedAt": job.completed_at,
    })
}

fn uuid_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Parses a filename suggestion for the dashboard's paste-URL preview.
/// Hands a path to the OS file manager. `explorer.exe` treats the argument as
/// ShellExecute does, so the default application opens the file; with
/// `/select,` it opens the containing folder with the file highlighted.
#[cfg(windows)]
fn spawn_file_action(path: &Path, select: bool) -> EngineResult<()> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = Command::new("explorer.exe");
    if select {
        command.arg(format!("/select,\"{}\"", path.display()));
    } else {
        command.arg(path.as_os_str());
    }
    command
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|error| {
            EngineError::new(
                ReasonCode::FileAccessDenied,
                format!("cannot open the file: {error}"),
            )
        })
}

#[cfg(not(windows))]
fn spawn_file_action(_path: &Path, _select: bool) -> EngineResult<()> {
    Err(EngineError::protocol(
        "opening files is implemented on Windows only",
    ))
}

/// Byte ranges may be resumed only when the server supports them *and*
/// sent a validator strong enough to prove the representation is unchanged.
/// Anything else is transferred as one plain stream instead of being left
/// in the browser.
fn use_ranges(range_supported: bool, validator_usable: bool) -> bool {
    range_supported && validator_usable
}

/// For an unverified automatic handoff, an HTML answer with no `.html`
/// filename is almost certainly a form/login page answering a GET it was
/// never meant to receive — leave those in the browser.
fn unverified_html_rejected(mime: Option<&str>, filename: &str) -> bool {
    let is_html = mime
        .map(|m| {
            m.split(';')
                .next()
                .unwrap_or(m)
                .trim()
                .eq_ignore_ascii_case("text/html")
        })
        .unwrap_or(false);
    if !is_html {
        return false;
    }
    let lower = filename.to_lowercase();
    !(lower.ends_with(".html") || lower.ends_with(".htm"))
}

pub fn suggested_filename(url: &Url) -> String {
    url.path_segments()
        .and_then(|mut segments| segments.next_back())
        .and_then(|last| {
            if last.is_empty() {
                None
            } else {
                Some(sanitize_filename(last, "download"))
            }
        })
        .unwrap_or_else(|| "download".to_string())
}

/// Re-exported so the host can reuse the same minimum segment size.
pub const MINIMUM_SEGMENT: u64 = MIN_SEGMENT_BYTES;

/// Reads a content-disposition header the way the engine does.
pub fn filename_from_header(value: &str) -> Option<String> {
    filename_from_content_disposition(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_require_support_and_a_usable_validator() {
        assert!(use_ranges(true, true));
        // Without either guarantee the job runs as one plain stream through
        // the engine rather than being handed back to the browser.
        assert!(!use_ranges(false, true));
        assert!(!use_ranges(true, false));
        assert!(!use_ranges(false, false));
    }

    #[test]
    fn small_files_still_use_one_worker() {
        // The size threshold limits parallelism, not eligibility.
        assert_eq!(Settings::default().worker_count_for(1024), 1);
    }

    #[test]
    fn unverified_html_answers_are_rejected_unless_the_file_is_html() {
        assert!(unverified_html_rejected(Some("text/html"), "download"));
        assert!(unverified_html_rejected(
            Some("text/html; charset=utf-8"),
            "export"
        ));
        assert!(!unverified_html_rejected(Some("text/html"), "page.html"));
        assert!(!unverified_html_rejected(Some("text/html"), "page.htm"));
        assert!(!unverified_html_rejected(Some("video/mp4"), "movie.mp4"));
        assert!(!unverified_html_rejected(Some("image/jpeg"), "photo.jpg"));
        assert!(!unverified_html_rejected(None, "archive.zip"));
    }
}
