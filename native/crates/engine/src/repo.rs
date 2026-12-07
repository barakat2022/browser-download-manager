//! Durable job state in SQLite (PRD ENG-014/015/016, 9.4, 18).
//!
//! Rules encoded here:
//! * cookies/authorization are never stored — there is no column for them;
//! * the full URL is stored only as a DPAPI ciphertext (see `crypto`);
//! * a checkpoint is committed only after the data was written *and* synced
//!   by the transfer layer, so a crash may re-download bytes but never skips
//!   bytes that were not durably written;
//! * on open, jobs that were mid-transfer are paused and their committed byte
//!   counts are re-derived from the segment rows (the durable truth).

use crate::config::Settings;
use crate::error::{EngineError, EngineResult};
use crate::sqlite::{Database, Param, Statement};
use protocol::ReasonCode;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobState {
    /// Job durably inserted, browser item not yet cancelled (PRD handoff 5).
    Prepared,
    Queued,
    Downloading,
    Paused,
    WaitingNetwork,
    Retrying,
    Finalizing,
    Completed,
    Failed,
    /// Cancelled by the user; the partial file was removed.
    Cancelled,
}

impl JobState {
    pub fn as_str(self) -> &'static str {
        match self {
            JobState::Prepared => "prepared",
            JobState::Queued => "queued",
            JobState::Downloading => "downloading",
            JobState::Paused => "paused",
            JobState::WaitingNetwork => "waiting_network",
            JobState::Retrying => "retrying",
            JobState::Finalizing => "finalizing",
            JobState::Completed => "completed",
            JobState::Failed => "failed",
            JobState::Cancelled => "cancelled",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "prepared" => JobState::Prepared,
            "queued" => JobState::Queued,
            "downloading" => JobState::Downloading,
            "paused" => JobState::Paused,
            "waiting_network" => JobState::WaitingNetwork,
            "retrying" => JobState::Retrying,
            "finalizing" => JobState::Finalizing,
            "completed" => JobState::Completed,
            "failed" => JobState::Failed,
            "cancelled" => JobState::Cancelled,
            _ => return None,
        })
    }

    /// States in which the engine owns the transfer.
    pub fn is_active(self) -> bool {
        matches!(
            self,
            JobState::Prepared
                | JobState::Queued
                | JobState::Downloading
                | JobState::WaitingNetwork
                | JobState::Retrying
                | JobState::Finalizing
        )
    }
}

#[derive(Debug, Clone)]
pub struct SegmentRow {
    pub segment_index: u32,
    pub start_byte: u64,
    /// Inclusive.
    pub end_byte: u64,
    pub committed_bytes: u64,
    pub state: String,
    pub retry_count: u32,
}

impl SegmentRow {
    pub fn next_offset(&self) -> u64 {
        self.start_byte.saturating_add(self.committed_bytes)
    }

    pub fn remaining(&self) -> u64 {
        (self.end_byte + 1).saturating_sub(self.next_offset())
    }
}

#[derive(Debug, Clone)]
pub struct Job {
    pub id: String,
    /// The browser download id this job was handed off from, if any. Unique,
    /// so a repeated event can never create a second job (PRD 8).
    pub handoff_key: Option<String>,
    pub filename: String,
    pub destination_path: PathBuf,
    pub temp_path: PathBuf,
    pub final_origin: String,
    pub source_url_ciphertext: Option<Vec<u8>>,
    pub final_url_ciphertext: Option<Vec<u8>>,
    pub expected_size: Option<u64>,
    pub mime_type: Option<String>,
    pub validator_kind: String,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub range_supported: bool,
    pub connection_limit: u8,
    pub state: JobState,
    pub bytes_committed: u64,
    pub retry_count: u32,
    pub last_error_code: Option<String>,
    pub sha256: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    pub completed_at: Option<u64>,
}

impl Job {
    /// True when the byte ranges of this job can be resumed across sessions:
    /// a segmented transfer always needs a strong validator (PRD ENG-020).
    pub fn resumable_after_restart(&self) -> bool {
        self.range_supported && self.validator_kind != "none" && self.validator_kind != "weak-etag"
    }
}

pub fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InsertOutcome {
    Created(String),
    /// A job for this handoff key already exists; the caller must not create
    /// a duplicate (PRD 8: duplicate events must be harmless).
    Existing(String),
}

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS downloads (
  id TEXT PRIMARY KEY,
  handoff_key TEXT UNIQUE,
  filename TEXT NOT NULL,
  destination_path TEXT NOT NULL,
  temp_path TEXT NOT NULL,
  final_origin TEXT NOT NULL,
  source_url_ciphertext BLOB,
  final_url_ciphertext BLOB,
  expected_size INTEGER,
  mime_type TEXT,
  validator_kind TEXT NOT NULL,
  etag TEXT,
  last_modified TEXT,
  range_supported INTEGER NOT NULL,
  connection_limit INTEGER NOT NULL,
  state TEXT NOT NULL,
  bytes_committed INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  sha256 TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE TABLE IF NOT EXISTS download_segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  download_id TEXT NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
  segment_index INTEGER NOT NULL,
  start_byte INTEGER NOT NULL,
  end_byte INTEGER NOT NULL,
  committed_bytes INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE(download_id, segment_index)
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_downloads_state ON downloads(state);
"#;

const JOB_COLUMNS: &str = "id, handoff_key, filename, destination_path, temp_path, final_origin,
    source_url_ciphertext, final_url_ciphertext, expected_size, mime_type, validator_kind, etag,
    last_modified, range_supported, connection_limit, state, bytes_committed, retry_count,
    last_error_code, sha256, created_at, updated_at, completed_at";

pub struct Repository {
    conn: Database,
}

impl Repository {
    pub fn open(path: &Path) -> EngineResult<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                EngineError::new(
                    ReasonCode::FileAccessDenied,
                    format!("cannot create the state directory: {e}"),
                )
            })?;
        }
        let conn = Database::open(path)?;
        // WAL lets a reader and the checkpointing writer coexist; keep FULL
        // sync so a committed offset is on disk. If the OS SQLite build
        // refuses WAL, fall back to the rollback journal (both are durable).
        if conn.execute_batch("PRAGMA journal_mode = WAL;").is_err() {
            conn.execute_batch("PRAGMA journal_mode = DELETE;")?;
        }
        conn.execute_batch("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;")?;
        conn.execute_batch(SCHEMA)?;
        let mut repo = Repository { conn };
        repo.recover()?;
        Ok(repo)
    }

    /// Pauses jobs that were mid-transfer and re-derives committed byte counts
    /// from the segment rows. Called on every open, before any job is served.
    pub fn recover(&mut self) -> EngineResult<()> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> EngineResult<()> {
            // `queued` is included: no scheduler survives the process, so a job
            // that was queued or running is now stopped and must be shown as
            // paused instead of pretending it is still waiting to start.
            self.conn.execute(
                "UPDATE downloads SET state = 'paused', updated_at = ?1
                 WHERE state IN ('downloading', 'retrying', 'finalizing', 'queued')",
                &[Param::Int(now_unix() as i64)],
            )?;
            self.conn.execute(
                "UPDATE download_segments SET state = 'pending' WHERE state = 'downloading'",
                &[],
            )?;
            self.conn.execute(
                "UPDATE downloads SET bytes_committed = COALESCE(
                    (SELECT SUM(committed_bytes) FROM download_segments WHERE download_id = downloads.id), 0)",
                &[],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => self.conn.execute_batch("COMMIT"),
            Err(error) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }

    /// Inserts a prepared job and its segments in one transaction.
    pub fn insert_prepared(
        &mut self,
        job: &Job,
        segments: &[SegmentRow],
    ) -> EngineResult<InsertOutcome> {
        if let Some(key) = &job.handoff_key {
            if let Some(existing) = self.job_id_by_handoff(key)? {
                return Ok(InsertOutcome::Existing(existing));
            }
        }
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> EngineResult<()> {
            self.conn.execute(
                "INSERT INTO downloads (
                    id, handoff_key, filename, destination_path, temp_path, final_origin,
                    source_url_ciphertext, final_url_ciphertext, expected_size, mime_type,
                    validator_kind, etag, last_modified, range_supported, connection_limit,
                    state, bytes_committed, retry_count, last_error_code, sha256,
                    created_at, updated_at, completed_at
                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,0,0,NULL,NULL,?17,?17,NULL)",
                &[
                    Param::Text(&job.id),
                    job.handoff_key.as_deref().map(Param::Text).unwrap_or(Param::Null),
                    Param::Text(&job.filename),
                    Param::Text(&job.destination_path.to_string_lossy()),
                    Param::Text(&job.temp_path.to_string_lossy()),
                    Param::Text(&job.final_origin),
                    job.source_url_ciphertext
                        .as_deref()
                        .map(Param::Blob)
                        .unwrap_or(Param::Null),
                    job.final_url_ciphertext
                        .as_deref()
                        .map(Param::Blob)
                        .unwrap_or(Param::Null),
                    job.expected_size
                        .map(|v| Param::Int(v as i64))
                        .unwrap_or(Param::Null),
                    job.mime_type.as_deref().map(Param::Text).unwrap_or(Param::Null),
                    Param::Text(&job.validator_kind),
                    job.etag.as_deref().map(Param::Text).unwrap_or(Param::Null),
                    job.last_modified.as_deref().map(Param::Text).unwrap_or(Param::Null),
                    Param::Int(job.range_supported as i64),
                    Param::Int(job.connection_limit as i64),
                    Param::Text(job.state.as_str()),
                    Param::Int(job.created_at as i64),
                ],
            )?;
            for segment in segments {
                self.conn.execute(
                    "INSERT INTO download_segments
                        (download_id, segment_index, start_byte, end_byte, committed_bytes, state, retry_count)
                     VALUES (?1,?2,?3,?4,?5,?6,?7)",
                    &[
                        Param::Text(&job.id),
                        Param::Int(segment.segment_index as i64),
                        Param::Int(segment.start_byte as i64),
                        Param::Int(segment.end_byte as i64),
                        Param::Int(segment.committed_bytes as i64),
                        Param::Text(&segment.state),
                        Param::Int(segment.retry_count as i64),
                    ],
                )?;
            }
            Ok(())
        })();
        match result {
            Ok(()) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(InsertOutcome::Created(job.id.clone()))
            }
            Err(error) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }

    fn job_id_by_handoff(&self, key: &str) -> EngineResult<Option<String>> {
        let mut statement = self
            .conn
            .prepare("SELECT id FROM downloads WHERE handoff_key = ?1")?;
        statement.bind_all(&[Param::Text(key)])?;
        if !statement.step()? {
            return Ok(None);
        }
        Ok(statement.text(0))
    }

    pub fn job(&self, id: &str) -> EngineResult<Option<Job>> {
        let mut statement = self.conn.prepare(&format!(
            "SELECT {JOB_COLUMNS} FROM downloads WHERE id = ?1"
        ))?;
        statement.bind_all(&[Param::Text(id)])?;
        if !statement.step()? {
            return Ok(None);
        }
        Ok(Some(row_to_job(&statement)))
    }

    pub fn jobs(&self) -> EngineResult<Vec<Job>> {
        let mut statement = self.conn.prepare(&format!(
            "SELECT {JOB_COLUMNS} FROM downloads ORDER BY created_at DESC"
        ))?;
        let mut jobs = Vec::new();
        while statement.step()? {
            jobs.push(row_to_job(&statement));
        }
        Ok(jobs)
    }

    pub fn segments(&self, download_id: &str) -> EngineResult<Vec<SegmentRow>> {
        let mut statement = self.conn.prepare(
            "SELECT segment_index, start_byte, end_byte, committed_bytes, state, retry_count
             FROM download_segments WHERE download_id = ?1 ORDER BY segment_index",
        )?;
        statement.bind_all(&[Param::Text(download_id)])?;
        let mut segments = Vec::new();
        while statement.step()? {
            segments.push(SegmentRow {
                segment_index: statement.int(0) as u32,
                start_byte: statement.int(1) as u64,
                end_byte: statement.int(2) as u64,
                committed_bytes: statement.int(3) as u64,
                state: statement.text(4).unwrap_or_else(|| "pending".to_string()),
                retry_count: statement.int(5) as u32,
            });
        }
        Ok(segments)
    }

    pub fn set_state(
        &mut self,
        id: &str,
        state: JobState,
        error: Option<ReasonCode>,
    ) -> EngineResult<()> {
        self.conn.execute(
            "UPDATE downloads SET state = ?2, last_error_code = ?3, updated_at = ?4 WHERE id = ?1",
            &[
                Param::Text(id),
                Param::Text(state.as_str()),
                error
                    .map(|code| Param::Text(code.as_str()))
                    .unwrap_or(Param::Null),
                Param::Int(now_unix() as i64),
            ],
        )
    }

    /// Forgets committed offsets for a job that cannot be resumed by offset.
    pub fn reset_segments(&mut self, id: &str) -> EngineResult<()> {
        self.conn.execute(
            "UPDATE download_segments SET committed_bytes = 0, state = 'pending' WHERE download_id = ?1",
            &[Param::Text(id)],
        )?;
        self.conn.execute(
            "UPDATE downloads SET bytes_committed = 0 WHERE id = ?1",
            &[Param::Text(id)],
        )
    }

    pub fn set_segment_state(&mut self, id: &str, segment: u32, state: &str) -> EngineResult<()> {
        self.conn.execute(
            "UPDATE download_segments SET state = ?3 WHERE download_id = ?1 AND segment_index = ?2",
            &[
                Param::Text(id),
                Param::Int(segment as i64),
                Param::Text(state),
            ],
        )
    }

    pub fn bump_retry(&mut self, id: &str) -> EngineResult<u32> {
        self.conn.execute(
            "UPDATE downloads SET retry_count = retry_count + 1, updated_at = ?2 WHERE id = ?1",
            &[Param::Text(id), Param::Int(now_unix() as i64)],
        )?;
        let mut statement = self
            .conn
            .prepare("SELECT retry_count FROM downloads WHERE id = ?1")?;
        statement.bind_all(&[Param::Text(id)])?;
        if !statement.step()? {
            return Err(EngineError::protocol("no job with that id"));
        }
        Ok(statement.int(0) as u32)
    }

    /// Commits durable segment offsets after the caller wrote and synced the
    /// bytes. Offsets only ever move forward.
    pub fn commit_progress(&mut self, id: &str, updates: &[(u32, u64)]) -> EngineResult<u64> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> EngineResult<()> {
            for (segment_index, committed) in updates {
                let mut statement = self.conn.prepare(
                    "UPDATE download_segments SET
                        committed_bytes = MAX(committed_bytes, ?3)
                     WHERE download_id = ?1 AND segment_index = ?2",
                )?;
                statement.bind_all(&[
                    Param::Text(id),
                    Param::Int(*segment_index as i64),
                    Param::Int(*committed as i64),
                ])?;
                statement.step()?;
            }
            self.conn.execute(
                "UPDATE downloads SET
                    bytes_committed = COALESCE(
                        (SELECT SUM(committed_bytes) FROM download_segments WHERE download_id = ?1), 0),
                    updated_at = ?2
                 WHERE id = ?1",
                &[Param::Text(id), Param::Int(now_unix() as i64)],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => {
                self.conn.execute_batch("COMMIT")?;
                self.bytes_committed(id)
            }
            Err(error) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }

    pub fn bytes_committed(&self, id: &str) -> EngineResult<u64> {
        let mut statement = self.conn.prepare(
            "SELECT COALESCE(SUM(committed_bytes), 0) FROM download_segments WHERE download_id = ?1",
        )?;
        statement.bind_all(&[Param::Text(id)])?;
        if !statement.step()? {
            return Ok(0);
        }
        Ok(statement.int(0) as u64)
    }

    pub fn set_completed(&mut self, id: &str, sha256: &str) -> EngineResult<()> {
        let now = now_unix() as i64;
        self.conn.execute(
            "UPDATE downloads SET state = 'completed', sha256 = ?2, completed_at = ?3,
                bytes_committed = COALESCE(expected_size, bytes_committed), updated_at = ?3
             WHERE id = ?1",
            &[Param::Text(id), Param::Text(sha256), Param::Int(now)],
        )
    }

    pub fn remove(&mut self, id: &str) -> EngineResult<()> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> EngineResult<()> {
            self.conn.execute(
                "DELETE FROM download_segments WHERE download_id = ?1",
                &[Param::Text(id)],
            )?;
            self.conn
                .execute("DELETE FROM downloads WHERE id = ?1", &[Param::Text(id)])?;
            Ok(())
        })();
        match result {
            Ok(()) => self.conn.execute_batch("COMMIT"),
            Err(error) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }

    pub fn load_settings(&self) -> EngineResult<Settings> {
        let mut statement = self
            .conn
            .prepare("SELECT value FROM kv WHERE key = 'settings'")?;
        if !statement.step()? {
            return Ok(Settings::default());
        }
        let raw = statement.text(0).unwrap_or_default();
        serde_json::from_str(&raw)
            .map_err(|e| EngineError::protocol(format!("invalid stored settings: {e}")))
    }

    pub fn save_settings(&mut self, settings: &Settings) -> EngineResult<()> {
        let json = serde_json::to_string(settings)
            .map_err(|e| EngineError::protocol(format!("cannot serialize settings: {e}")))?;
        self.conn.execute(
            "INSERT INTO kv (key, value) VALUES ('settings', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            &[Param::Text(&json)],
        )
    }
}

fn row_to_job(statement: &Statement) -> Job {
    let state = statement.text(15).unwrap_or_default();
    Job {
        id: statement.text(0).unwrap_or_default(),
        handoff_key: statement.text(1),
        filename: statement.text(2).unwrap_or_default(),
        destination_path: PathBuf::from(statement.text(3).unwrap_or_default()),
        temp_path: PathBuf::from(statement.text(4).unwrap_or_default()),
        final_origin: statement.text(5).unwrap_or_default(),
        source_url_ciphertext: statement.optional_blob(6),
        final_url_ciphertext: statement.optional_blob(7),
        expected_size: statement.optional_int(8).map(|v| v as u64),
        mime_type: statement.text(9),
        validator_kind: statement.text(10).unwrap_or_else(|| "none".to_string()),
        etag: statement.text(11),
        last_modified: statement.text(12),
        range_supported: statement.int(13) != 0,
        connection_limit: statement.int(14) as u8,
        state: JobState::parse(&state).unwrap_or(JobState::Failed),
        bytes_committed: statement.int(16) as u64,
        retry_count: statement.int(17) as u32,
        last_error_code: statement.text(18),
        sha256: statement.text(19),
        created_at: statement.int(20) as u64,
        updated_at: statement.int(21) as u64,
        completed_at: statement.optional_int(22).map(|v| v as u64),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_db(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bdm-repo-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join("state.sqlite")
    }

    fn job(id: &str, handoff: Option<&str>) -> Job {
        Job {
            id: id.to_string(),
            handoff_key: handoff.map(str::to_string),
            filename: "file.bin".to_string(),
            destination_path: PathBuf::from("C:/Downloads/file.bin"),
            temp_path: PathBuf::from("C:/Downloads/file.bin.part"),
            final_origin: "https://example.com".to_string(),
            source_url_ciphertext: Some(vec![1, 2, 3]),
            final_url_ciphertext: None,
            expected_size: Some(100),
            mime_type: Some("application/octet-stream".to_string()),
            validator_kind: "etag".to_string(),
            etag: Some("\"v1\"".to_string()),
            last_modified: None,
            range_supported: true,
            connection_limit: 2,
            state: JobState::Prepared,
            bytes_committed: 0,
            retry_count: 0,
            last_error_code: None,
            sha256: None,
            created_at: now_unix(),
            updated_at: now_unix(),
            completed_at: None,
        }
    }

    fn segments() -> Vec<SegmentRow> {
        vec![
            SegmentRow {
                segment_index: 0,
                start_byte: 0,
                end_byte: 49,
                committed_bytes: 0,
                state: "pending".into(),
                retry_count: 0,
            },
            SegmentRow {
                segment_index: 1,
                start_byte: 50,
                end_byte: 99,
                committed_bytes: 0,
                state: "pending".into(),
                retry_count: 0,
            },
        ]
    }

    #[test]
    fn stores_and_loads_a_job() {
        let path = temp_db("store");
        let mut repo = Repository::open(&path).unwrap();
        let outcome = repo
            .insert_prepared(&job("a", Some("7")), &segments())
            .unwrap();
        assert_eq!(outcome, InsertOutcome::Created("a".into()));
        let loaded = repo.job("a").unwrap().unwrap();
        assert_eq!(loaded.filename, "file.bin");
        assert_eq!(loaded.expected_size, Some(100));
        assert!(loaded.range_supported);
        assert_eq!(loaded.state, JobState::Prepared);
        assert_eq!(
            loaded.source_url_ciphertext.as_deref(),
            Some(&[1u8, 2, 3][..])
        );
        assert_eq!(repo.segments("a").unwrap().len(), 2);
        assert_eq!(repo.load_settings().unwrap(), Settings::default());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn duplicate_handoff_events_do_not_create_second_jobs() {
        let path = temp_db("duplicate");
        let mut repo = Repository::open(&path).unwrap();
        let first = repo
            .insert_prepared(&job("a", Some("7")), &segments())
            .unwrap();
        let second = repo
            .insert_prepared(&job("b", Some("7")), &segments())
            .unwrap();
        assert_eq!(first, InsertOutcome::Created("a".into()));
        assert_eq!(second, InsertOutcome::Existing("a".into()));
        assert_eq!(repo.jobs().unwrap().len(), 1);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn progress_never_goes_backwards() {
        let path = temp_db("progress");
        let mut repo = Repository::open(&path).unwrap();
        repo.insert_prepared(&job("a", None), &segments()).unwrap();
        assert_eq!(repo.commit_progress("a", &[(0, 30), (1, 10)]).unwrap(), 40);
        assert_eq!(repo.commit_progress("a", &[(0, 20)]).unwrap(), 40);
        assert_eq!(repo.bytes_committed("a").unwrap(), 40);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn recovery_pauses_interrupted_jobs_from_durable_segments() {
        let path = temp_db("recovery");
        {
            let mut repo = Repository::open(&path).unwrap();
            repo.insert_prepared(&job("a", None), &segments()).unwrap();
            repo.set_state("a", JobState::Downloading, None).unwrap();
            repo.set_segment_state("a", 0, "downloading").unwrap();
            repo.commit_progress("a", &[(0, 50)]).unwrap();
            // A later write that was never committed is lost by design.
        }
        let mut repo = Repository::open(&path).unwrap();
        let loaded = repo.job("a").unwrap().unwrap();
        assert_eq!(loaded.state, JobState::Paused);
        assert_eq!(loaded.bytes_committed, 50);
        let segments = repo.segments("a").unwrap();
        assert_eq!(segments[0].committed_bytes, 50);
        assert_eq!(segments[0].next_offset(), 50);
        assert_eq!(segments[1].remaining(), 50);
        assert_eq!(segments[0].state, "pending");
        assert_eq!(
            repo.commit_progress("a", &[(0, 60)]).unwrap(),
            60,
            "resume continues from the durable offset"
        );
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn completes_and_removes_jobs() {
        let path = temp_db("complete");
        let mut repo = Repository::open(&path).unwrap();
        repo.insert_prepared(&job("a", None), &segments()).unwrap();
        repo.commit_progress("a", &[(0, 50), (1, 50)]).unwrap();
        repo.set_completed("a", "abc").unwrap();
        let loaded = repo.job("a").unwrap().unwrap();
        assert_eq!(loaded.state, JobState::Completed);
        assert_eq!(loaded.sha256.as_deref(), Some("abc"));
        assert_eq!(loaded.bytes_committed, 100);
        assert!(loaded.completed_at.is_some());
        repo.remove("a").unwrap();
        assert!(repo.job("a").unwrap().is_none());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn persists_settings_after_clamping() {
        let path = temp_db("settings");
        {
            let mut repo = Repository::open(&path).unwrap();
            let sanitized = Settings {
                per_file_connections: 8,
                ..Settings::default()
            }
            .sanitize();
            repo.save_settings(&sanitized.settings).unwrap();
        }
        let repo = Repository::open(&path).unwrap();
        assert_eq!(repo.load_settings().unwrap().per_file_connections, 8);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn schema_has_no_place_for_cookies_or_authorization() {
        let path = temp_db("schema");
        let repo = Repository::open(&path).unwrap();
        let mut statement = repo
            .conn
            .prepare("SELECT name FROM pragma_table_info('downloads')")
            .unwrap();
        let mut columns = Vec::new();
        while statement.step().unwrap() {
            columns.push(statement.text(0).unwrap_or_default().to_ascii_lowercase());
        }
        for column in &columns {
            assert!(!column.contains("cookie"), "unexpected column {column}");
            assert!(
                !column.contains("authorization"),
                "unexpected column {column}"
            );
            assert!(!column.contains("header"), "unexpected column {column}");
            assert!(!column.contains("token"), "unexpected column {column}");
        }
        assert!(columns.iter().any(|c| c == "source_url_ciphertext"));
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn resumability_requires_a_strong_validator() {
        let mut j = job("a", None);
        assert!(j.resumable_after_restart());
        j.validator_kind = "none".into();
        assert!(!j.resumable_after_restart());
        j.validator_kind = "etag".into();
        j.range_supported = false;
        assert!(!j.resumable_after_restart());
    }
}
