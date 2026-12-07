//! Segmented transfer: bounded streaming writes, durable checkpoints, retries,
//! pause/cancel and atomic finalisation (PRD ENG-008…ENG-021).
//!
//! Concurrency model: workers only read from the network and push chunks into
//! a *bounded* channel. A single writer task owns the `.part` file, writes
//! each chunk at its absolute offset, and is the only place that syncs data
//! and commits durable offsets to SQLite. That removes shared-file-pointer
//! races without holding a lock across network reads.

use crate::config::Settings;
use crate::error::{EngineError, EngineResult};
use crate::http::{fields_of, HttpEngine, RequestContext};
use crate::repo::{now_unix, JobState, Repository};
use crate::retry::{classify_status, parse_retry_after, Backoff, StatusClass};
use crate::validate::{check_range_response, check_stream_response, ExpectedRange, Validator};
use futures_util::StreamExt;
use protocol::ReasonCode;
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Mutex, Notify, Semaphore};
use tokio::task::JoinSet;
use url::Url;

/// Sync the file and commit offsets at least this often.
pub const CHECKPOINT_BYTES: u64 = 4 * 1024 * 1024;
/// Emit at most four progress events per second and job (PRD 9.3, 12).
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// Pause/cancel state shared with the workers. There is no polling loop:
/// workers await `Notify` while paused and between changes.
#[derive(Clone, Default)]
pub struct Control {
    paused: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl Control {
    pub fn new() -> Self {
        Control::default()
    }

    pub fn pause(&self) {
        self.paused.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn resume(&self) {
        self.paused.store(false, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.paused.store(false, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    /// Waits while paused. Returns `false` when the job was cancelled.
    async fn wait_until_runnable(&self) -> bool {
        loop {
            if self.is_cancelled() {
                return false;
            }
            if !self.is_paused() {
                return true;
            }
            self.notify.notified().await;
        }
    }
}

/// Simple token-bucket speed limiter shared by the workers of one job.
#[derive(Clone)]
pub struct Limiter {
    bps: Option<u64>,
    next_allowed: Arc<Mutex<Instant>>,
}

impl Limiter {
    pub fn new(bps: Option<u64>) -> Self {
        Limiter {
            bps: bps.filter(|v| *v > 0),
            next_allowed: Arc::new(Mutex::new(Instant::now())),
        }
    }

    pub async fn consume(&self, bytes: u64) {
        let Some(bps) = self.bps else { return };
        let slot = {
            let mut next = self.next_allowed.lock().await;
            let now = Instant::now();
            let start = if *next > now { *next } else { now };
            let cost = Duration::from_secs_f64(bytes as f64 / bps as f64);
            *next = start + cost;
            start
        };
        let now = Instant::now();
        if slot > now {
            tokio::time::sleep(slot - now).await;
        }
    }
}

#[derive(Debug, Clone)]
pub struct Progress {
    pub job_id: String,
    pub state: JobState,
    pub bytes: u64,
    pub total: Option<u64>,
    pub speed_bps: u64,
    pub connections: u8,
    pub reason: Option<ReasonCode>,
}

/// One planned segment with its durable and in-flight counters.
#[derive(Debug, Clone)]
pub struct Plan {
    pub index: u32,
    pub start: u64,
    /// Inclusive end offset.
    pub end: u64,
    /// Bytes below `committed` are synced *and* recorded in SQLite.
    pub committed: u64,
    /// Bytes below `written` were accepted by the writer.
    pub written: u64,
}

impl Plan {
    pub fn is_empty(&self) -> bool {
        self.end < self.start
    }

    pub fn len(&self) -> u64 {
        if self.is_empty() {
            0
        } else {
            self.end - self.start + 1
        }
    }

    pub fn remaining(&self) -> u64 {
        self.len().saturating_sub(self.written)
    }
}

#[cfg(windows)]
fn write_at(file: &std::fs::File, offset: u64, buf: &[u8]) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    let mut written = 0usize;
    while written < buf.len() {
        match file.seek_write(&buf[written..], offset + written as u64)? {
            0 => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "offset write wrote zero bytes",
                ))
            }
            n => written += n,
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn write_at(file: &std::fs::File, offset: u64, buf: &[u8]) -> io::Result<()> {
    use std::io::{Seek, SeekFrom, Write};
    let mut f = file;
    f.seek(SeekFrom::Start(offset))?;
    f.write_all(buf)
}

fn io_error(e: io::Error) -> EngineError {
    // Disk-full and permission problems are distinct for the user (ENG-018).
    if e.kind() == io::ErrorKind::PermissionDenied {
        return EngineError::new(
            ReasonCode::FileAccessDenied,
            "the file could not be written",
        );
    }
    match e.raw_os_error() {
        // ERROR_DISK_FULL / ERROR_HANDLE_DISK_FULL on Windows.
        Some(112) | Some(39) => EngineError::new(ReasonCode::DiskFull, "the disk is full"),
        _ => {
            if e.kind() == io::ErrorKind::StorageFull {
                EngineError::new(ReasonCode::DiskFull, "the disk is full")
            } else {
                EngineError::new(ReasonCode::FileAccessDenied, format!("write failed: {e}"))
            }
        }
    }
}

enum WriteMsg {
    Chunk { index: u32, data: Vec<u8> },
}

/// Owns the `.part` file and the durable checkpointing.
struct Writer {
    file: std::fs::File,
    plans: Vec<Plan>,
    repo: Arc<Mutex<Repository>>,
    job_id: String,
    total_bytes: u64,
    unsynced: u64,
    last_progress: Instant,
    last_progress_bytes: u64,
    progress: mpsc::Sender<Progress>,
    connections: u8,
}

impl Writer {
    fn total_written(&self) -> u64 {
        self.plans.iter().map(|p| p.written).sum()
    }

    async fn write_chunk(&mut self, index: u32, data: &[u8]) -> EngineResult<()> {
        let Some(plan) = self.plans.iter_mut().find(|p| p.index == index) else {
            return Err(EngineError::new(
                ReasonCode::RangeResponseInvalid,
                "a chunk arrived for an unknown segment",
            ));
        };
        let offset = plan.start + plan.written;
        if offset + data.len() as u64 - 1 > plan.end {
            // A response that overruns its segment would corrupt a neighbour.
            return Err(EngineError::new(
                ReasonCode::RangeResponseInvalid,
                "a chunk overruns its segment",
            ));
        }
        let written = plan.written;
        write_at(&self.file, offset, data).map_err(io_error)?;
        if let Some(plan) = self.plans.iter_mut().find(|p| p.index == index) {
            plan.written = written + data.len() as u64;
        }
        self.unsynced += data.len() as u64;
        if self.unsynced >= CHECKPOINT_BYTES {
            self.checkpoint().await;
        }
        self.maybe_emit_progress().await;
        Ok(())
    }

    /// Syncs the file, then commits offsets. The order matters: an offset is
    /// durable only once the bytes below it are on disk (PRD ENG-015).
    async fn checkpoint(&mut self) {
        if self.unsynced == 0 {
            return;
        }
        let Ok(file) = self.file.try_clone() else {
            return;
        };
        let synced = tokio::task::spawn_blocking(move || file.sync_data()).await;
        if !matches!(synced, Ok(Ok(()))) {
            return;
        }
        let updates: Vec<(u32, u64)> = self
            .plans
            .iter()
            .filter(|p| p.written > p.committed)
            .map(|p| (p.index, p.start + p.written))
            .collect();
        self.unsynced = 0;
        if updates.is_empty() {
            return;
        }
        let mut repo = self.repo.lock().await;
        if repo.commit_progress(&self.job_id, &updates).is_ok() {
            for plan in self.plans.iter_mut() {
                plan.committed = plan.start + plan.written;
            }
        }
    }

    async fn maybe_emit_progress(&mut self) {
        let elapsed = self.last_progress.elapsed();
        if elapsed < PROGRESS_INTERVAL {
            return;
        }
        let bytes = self.total_written();
        let speed_bps =
            (bytes.saturating_sub(self.last_progress_bytes)) as f64 / elapsed.as_secs_f64();
        self.last_progress = Instant::now();
        self.last_progress_bytes = bytes;
        let _ = self
            .progress
            .send(Progress {
                job_id: self.job_id.clone(),
                state: JobState::Downloading,
                bytes,
                total: Some(self.total_bytes),
                speed_bps: speed_bps as u64,
                connections: self.connections,
                reason: None,
            })
            .await;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AttemptOutcome {
    Done,
    Paused,
    Cancelled,
}

fn fatal_status_error(status: u16) -> EngineError {
    match status {
        401 | 403 => EngineError::new(
            ReasonCode::AuthRequired,
            "the server requires a session this download does not have",
        ),
        404 | 410 => EngineError::new(ReasonCode::HttpStatus, "the file is no longer available"),
        416 => EngineError::new(
            ReasonCode::ResourceChanged,
            "the server rejected the range: the representation changed",
        ),
        other => EngineError::new(
            ReasonCode::HttpStatus,
            format!("the server answered {other}"),
        ),
    }
}

#[allow(clippy::too_many_arguments)]
async fn fetch_segment(
    http: Arc<HttpEngine>,
    url: Url,
    plan: Plan,
    total: u64,
    validator: Validator,
    range_supported: bool,
    ctx: RequestContext,
    writer: mpsc::Sender<WriteMsg>,
    settings: Settings,
    control: Control,
    limiter: Limiter,
) -> EngineResult<AttemptOutcome> {
    let mut pushed = plan.written;
    let mut backoff = Backoff::new(settings.max_retries);

    loop {
        if !control.wait_until_runnable().await {
            return Ok(AttemptOutcome::Cancelled);
        }
        if pushed >= plan.len() {
            return Ok(AttemptOutcome::Done);
        }

        let start = plan.start + pushed;
        let expected = ExpectedRange {
            start,
            end: plan.end,
            total,
        };

        let response = if range_supported {
            match http
                .open_range(&url, (start, plan.end), validator.if_range.as_deref(), &ctx)
                .await
            {
                Ok((_final_url, response)) => response,
                Err(error) => {
                    let retryable = matches!(
                        error.code,
                        ReasonCode::NetworkOffline | ReasonCode::ServerRateLimited
                    );
                    if retryable {
                        if let Some(delay) = backoff.next(None, jitter()) {
                            tokio::time::sleep(delay).await;
                            continue;
                        }
                    }
                    return Err(error);
                }
            }
        } else {
            // The server ignored the range probe, so a plain GET is the only
            // request it understands. A stream has no offset to resume at, so
            // once bytes were written a broken stream must fail rather than
            // append a second copy of the file.
            if pushed > 0 {
                return Err(EngineError::new(
                    ReasonCode::NetworkOffline,
                    "the single-stream connection broke",
                ));
            }
            match http.open_stream(&url, &ctx).await {
                Ok((_final_url, response)) => response,
                Err(error) => return Err(error),
            }
        };

        let fields = fields_of(&response);
        let retry_after = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| parse_retry_after(v, now_unix()));

        match classify_status(fields.status) {
            StatusClass::Success => {}
            StatusClass::RetryAfter | StatusClass::Transient => {
                let status = fields.status;
                let rate_limited = matches!(classify_status(status), StatusClass::RetryAfter);
                drop(response);
                match backoff.next(retry_after, jitter()) {
                    Some(delay) => {
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    None => {
                        let error = if rate_limited {
                            EngineError::new(
                                ReasonCode::ServerRateLimited,
                                "the server keeps rate-limiting this download",
                            )
                        } else {
                            fatal_status_error(status)
                        };
                        return Err(error);
                    }
                }
            }
            StatusClass::Fatal => return Err(fatal_status_error(fields.status)),
        }

        if range_supported {
            // The representation must be unchanged before a resumed range is used.
            if let Some(expected_etag) = validator.etag.as_ref() {
                if fields.etag.as_ref() != Some(expected_etag) {
                    return Err(EngineError::new(
                        ReasonCode::ResourceChanged,
                        "the ETag changed while the download was running",
                    ));
                }
            }

            check_range_response(
                fields.status,
                fields.content_range.as_deref(),
                fields.content_length,
                &expected,
            )?;
        } else {
            check_stream_response(fields.status, fields.content_length, plan.len())?;
        }

        let mut stream = response.bytes_stream();
        let mut interrupted = false;
        while let Some(chunk) = stream.next().await {
            let data = match chunk {
                Ok(data) => data,
                Err(_) => {
                    interrupted = true;
                    break;
                }
            };
            if data.is_empty() {
                continue;
            }
            let room = plan.len() - pushed;
            if data.len() as u64 > room {
                return Err(EngineError::new(
                    ReasonCode::RangeResponseInvalid,
                    "the server sent more bytes than the segment can hold",
                ));
            }
            limiter.consume(data.len() as u64).await;
            if !control.wait_until_runnable().await {
                return Ok(AttemptOutcome::Cancelled);
            }
            if control.is_paused() {
                return Ok(AttemptOutcome::Paused);
            }
            if writer
                .send(WriteMsg::Chunk {
                    index: plan.index,
                    data: data.to_vec(),
                })
                .await
                .is_err()
            {
                return Err(EngineError::new(
                    ReasonCode::FileAccessDenied,
                    "the writer stopped accepting data",
                ));
            }
            pushed += data.len() as u64;
            if pushed >= plan.len() {
                break;
            }
        }

        if pushed >= plan.len() {
            return Ok(AttemptOutcome::Done);
        }

        // Either the connection broke or the body ended early: retry the rest
        // of this segment from the bytes the writer already accepted.
        let reason = if interrupted {
            EngineError::new(ReasonCode::NetworkOffline, "the connection broke")
        } else {
            EngineError::new(
                ReasonCode::NetworkOffline,
                "the response ended before the segment was complete",
            )
        };
        if !range_supported {
            // No offsets: a restart would have to begin at zero, which is the
            // user's explicit decision, not an automatic retry.
            return Err(reason);
        }
        match backoff.next(None, jitter()) {
            Some(delay) => {
                tokio::time::sleep(delay).await;
                continue;
            }
            None => return Err(reason),
        }
    }
}

/// Cheap, non-cryptographic jitter so workers do not retry in lockstep.
fn jitter() -> f64 {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::from(d.subsec_nanos()))
        .unwrap_or(0);
    (nanos % 10_000) as f64 / 10_000.0
}

pub struct RunJob {
    pub job_id: String,
    pub url: Url,
    /// The user's connection setting for this job (the number of workers).
    pub connections: u8,
    pub total_bytes: u64,
    pub validator: Validator,
    /// `false` when the server ignored the range probe: one plain GET.
    pub range_supported: bool,
    pub ctx: RequestContext,
    pub plans: Vec<Plan>,
    pub temp_path: PathBuf,
    pub destination: PathBuf,
}

pub struct TransferDeps {
    pub http: Arc<HttpEngine>,
    /// Shared across every job: at most `MAX_GLOBAL_WORKERS` range requests
    /// are in flight at once, no matter how many jobs or connections ask.
    pub budget: Arc<Semaphore>,
    pub repo: Arc<Mutex<Repository>>,
    pub settings: Settings,
    pub progress: mpsc::Sender<Progress>,
}

/// Runs one job to completion, pause or failure.
///
/// The `.part` file is never deleted here: a failed or paused job must stay
/// resumable from its durable offsets.
pub async fn run(deps: TransferDeps, job: RunJob, control: Control) -> EngineResult<JobState> {
    let total = job.total_bytes;
    // The plan can hold more segments than connections: the extra segments are
    // the work queue that keeps a fast connection busy to the very end.
    let pending_count = job.plans.iter().filter(|plan| plan.remaining() > 0).count();
    let connections = job.connections.max(1).min(pending_count.max(1) as u8);

    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&job.temp_path)
        .map_err(io_error)?;
    let current_len = file.metadata().map_err(io_error)?.len();
    if current_len < total {
        file.set_len(total).map_err(io_error)?;
    }

    // Deep enough that sixteen readers are not throttled by disk latency, but
    // bounded so buffered chunks can never grow without limit.
    let (tx, mut rx) = mpsc::channel::<WriteMsg>(64);
    let mut writer = Writer {
        file,
        plans: job.plans.clone(),
        repo: deps.repo.clone(),
        job_id: job.job_id.clone(),
        total_bytes: total,
        unsynced: 0,
        last_progress: Instant::now(),
        last_progress_bytes: 0,
        progress: deps.progress.clone(),
        connections,
    };
    let writer_task = tokio::spawn(async move {
        let mut error: Option<EngineError> = None;
        while let Some(WriteMsg::Chunk { index, data }) = rx.recv().await {
            if let Err(e) = writer.write_chunk(index, &data).await {
                error = Some(e);
                break;
            }
        }
        // Drain anything already queued, then make the accepted bytes durable.
        rx.close();
        while let Ok(WriteMsg::Chunk { index, data }) = rx.try_recv() {
            if error.is_none() {
                if let Err(e) = writer.write_chunk(index, &data).await {
                    error = Some(e);
                }
            }
        }
        writer.checkpoint().await;
        (writer.plans, error)
    });

    let limiter = Limiter::new(deps.settings.per_download_speed_limit_bps);
    let mut workers = JoinSet::new();
    let mut failure: Option<EngineError> = None;
    let mut paused = false;
    let mut cancelled = false;

    // Work stealing: every worker pulls the next remaining segment from one
    // shared queue, so no connection idles while another still carries a large
    // tail. Segment ownership stays exclusive (one pop, one worker), and the
    // writer still owns the only file handle.
    let pending: VecDeque<Plan> = job
        .plans
        .iter()
        .filter(|plan| plan.remaining() > 0)
        .cloned()
        .collect();
    let queue = Arc::new(Mutex::new(pending));

    for _ in 0..usize::from(connections) {
        let http = deps.http.clone();
        let budget = deps.budget.clone();
        let url = job.url.clone();
        let validator = job.validator.clone();
        let range_supported = job.range_supported;
        let ctx = job.ctx.clone();
        let writer = tx.clone();
        let settings = deps.settings.clone();
        let control = control.clone();
        let limiter = limiter.clone();
        let queue = queue.clone();
        workers.spawn(async move {
            loop {
                let next = {
                    let mut queue = queue.lock().await;
                    queue.pop_front()
                };
                let Some(plan) = next else {
                    return Ok(AttemptOutcome::Done);
                };
                // The permit is held for this segment only, so a worker that
                // is waiting for work never occupies a slot.
                let permit = budget.clone().acquire_owned().await.map_err(|_| {
                    EngineError::new(ReasonCode::NetworkOffline, "the worker budget was closed")
                })?;
                let outcome = fetch_segment(
                    http.clone(),
                    url.clone(),
                    plan,
                    total,
                    validator.clone(),
                    range_supported,
                    ctx.clone(),
                    writer.clone(),
                    settings.clone(),
                    control.clone(),
                    limiter.clone(),
                )
                .await;
                drop(permit);
                match outcome? {
                    // The segment is complete; take the next one if any.
                    AttemptOutcome::Done => continue,
                    other => return Ok(other),
                }
            }
        });
    }
    drop(tx);

    while let Some(joined) = workers.join_next().await {
        match joined {
            Ok(Ok(AttemptOutcome::Done)) => {}
            Ok(Ok(AttemptOutcome::Paused)) => paused = true,
            Ok(Ok(AttemptOutcome::Cancelled)) => cancelled = true,
            Ok(Err(error)) => {
                if failure.is_none() {
                    failure = Some(error);
                }
                control.cancel();
            }
            Err(join_error) => {
                if failure.is_none() {
                    failure = Some(EngineError::new(
                        ReasonCode::NetworkOffline,
                        format!("a worker stopped unexpectedly: {join_error}"),
                    ));
                }
                control.cancel();
            }
        }
    }

    let (plans, writer_error) = writer_task.await.map_err(|e| {
        EngineError::new(
            ReasonCode::FileAccessDenied,
            format!("the writer stopped: {e}"),
        )
    })?;

    if let Some(error) = failure {
        return Err(error);
    }
    if let Some(error) = writer_error {
        return Err(error);
    }
    if cancelled || paused {
        return Ok(JobState::Paused);
    }

    for plan in &plans {
        if plan.written < plan.len() {
            return Err(EngineError::new(
                ReasonCode::NetworkOffline,
                "a segment finished without all of its bytes",
            ));
        }
    }

    let written = std::fs::metadata(&job.temp_path).map_err(io_error)?.len();
    if written != total {
        return Err(EngineError::new(
            ReasonCode::RangeResponseInvalid,
            "the completed file does not have the expected size",
        ));
    }

    let hash_path = job.temp_path.clone();
    let sha = tokio::task::spawn_blocking(move || compute_sha256(&hash_path))
        .await
        .map_err(|e| {
            EngineError::new(ReasonCode::FileAccessDenied, format!("hashing failed: {e}"))
        })??;

    // FlushFileBuffers needs a writable handle on Windows, so `.read(true)`
    // alone would fail with `ERROR_ACCESS_DENIED`.
    let sync_file = std::fs::OpenOptions::new()
        .write(true)
        .open(&job.temp_path)
        .map_err(io_error)?;
    let sync_result = tokio::task::spawn_blocking(move || sync_file.sync_all()).await;
    if !matches!(sync_result, Ok(Ok(()))) {
        return Err(EngineError::new(
            ReasonCode::FileAccessDenied,
            "the file could not be flushed before finalising",
        ));
    }

    if job.destination.exists() {
        std::fs::remove_file(&job.destination).map_err(io_error)?;
    }
    std::fs::rename(&job.temp_path, &job.destination).map_err(io_error)?;

    let _ = deps
        .progress
        .send(Progress {
            job_id: job.job_id.clone(),
            state: JobState::Completed,
            bytes: total,
            total: Some(total),
            speed_bps: 0,
            connections,
            reason: None,
        })
        .await;

    let mut repo = deps.repo.lock().await;
    repo.set_completed(&job.job_id, &sha)?;
    Ok(JobState::Completed)
}

/// Streams the finished file through SHA-256 (PRD ENG-023). The digest is for
/// local diagnostics only; it is not proof of what the server sent.
pub fn compute_sha256(path: &Path) -> EngineResult<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(io_error)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 128 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(io_error)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_transitions() {
        let control = Control::new();
        assert!(!control.is_paused());
        control.pause();
        assert!(control.is_paused());
        control.resume();
        assert!(!control.is_paused());
        control.cancel();
        assert!(control.is_cancelled());
        assert!(!control.is_paused());
    }

    #[tokio::test]
    async fn pause_wait_returns_false_after_cancel() {
        let control = Control::new();
        control.pause();
        let clone = control.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            clone.cancel();
        });
        assert!(!control.wait_until_runnable().await);
    }

    #[tokio::test]
    async fn limiter_without_a_limit_does_not_sleep() {
        let limiter = Limiter::new(None);
        let start = Instant::now();
        limiter.consume(1024 * 1024).await;
        assert!(start.elapsed() < Duration::from_millis(50));
    }

    #[test]
    fn plan_reporting_is_consistent() {
        let plan = Plan {
            index: 0,
            start: 100,
            end: 299,
            committed: 100,
            written: 120,
        };
        assert_eq!(plan.len(), 200);
        assert_eq!(plan.remaining(), 80);
    }

    #[test]
    fn writes_at_absolute_offsets() {
        let path = std::env::temp_dir().join(format!("bdm-write-{}.bin", std::process::id()));
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        file.set_len(8).unwrap();
        write_at(&file, 0, b"abcd").unwrap();
        write_at(&file, 4, b"efgh").unwrap();
        write_at(&file, 2, b"XY").unwrap();
        drop(file);
        let data = std::fs::read(&path).unwrap();
        assert_eq!(&data, b"abXYefgh");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn maps_disk_full_and_permission_errors() {
        let disk_full = io_error(io::Error::from_raw_os_error(112));
        assert_eq!(disk_full.code, ReasonCode::DiskFull);
        let denied = io_error(io::Error::from(io::ErrorKind::PermissionDenied));
        assert_eq!(denied.code, ReasonCode::FileAccessDenied);
    }

    #[test]
    fn hashes_a_known_file() {
        let path = std::env::temp_dir().join(format!("bdm-hash-{}.bin", std::process::id()));
        std::fs::write(&path, b"abc").unwrap();
        let sha = compute_sha256(&path).unwrap();
        assert_eq!(
            sha,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let _ = std::fs::remove_file(&path);
    }
}
