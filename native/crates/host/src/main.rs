//! Native Messaging host (PRD 9.3, 4.4).
//!
//! Chrome/Edge launch this process and exchange 32-bit length-prefixed JSON on
//! stdin/stdout. `stdout` is protocol-only: every log line goes to `stderr`.
//! The host never writes file data into the channel, never logs URLs, query
//! strings, cookies or headers, and holds at most a bounded number of messages.

use engine::{CookieGrant, Engine, EngineError, PrepareRequest};
use protocol::{read_frame, write_frame, Envelope, ReasonCode, MAX_FRAME_BYTES, PROTOCOL_VERSION};
use serde_json::{json, Value};
use std::path::PathBuf;
use tokio::sync::mpsc;

/// Default state location, per user, next to the installed host.
fn state_path() -> PathBuf {
    if let Some(dir) = std::env::var_os("BDM_STATE_DIR") {
        return PathBuf::from(dir).join("state.sqlite");
    }
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("BrowserDownloadManager").join("state.sqlite")
}

/// Sends frames to `stdout` from one dedicated thread, so no two tasks can
/// interleave a partial frame.
#[derive(Clone)]
struct Outgoing {
    tx: mpsc::Sender<String>,
}

impl Outgoing {
    fn spawn() -> Self {
        let (tx, mut rx) = mpsc::channel::<String>(256);
        std::thread::spawn(move || {
            let stdout = std::io::stdout();
            let mut lock = stdout.lock();
            while let Some(text) = rx.blocking_recv() {
                if write_frame(&mut lock, &text, MAX_FRAME_BYTES).is_err() {
                    break;
                }
            }
        });
        Outgoing { tx }
    }

    /// Responses are never dropped; if the browser stops reading, the host
    /// would rather wait than lose a reply.
    async fn send(&self, envelope: Envelope) {
        let Ok(text) = envelope.to_json() else { return };
        let _ = self.tx.send(text).await;
    }

    /// Events and progress are best-effort: a full queue drops the oldest
    /// update rather than stalling a transfer (PRD 9.3 rate limiting).
    fn try_send(&self, envelope: Envelope) {
        if let Ok(text) = envelope.to_json() {
            let _ = self.tx.try_send(text);
        }
    }
}

fn error_envelope(request_id: u64, error: EngineError) -> Envelope {
    Envelope::new(
        "error",
        request_id,
        json!({ "code": error.code.as_str(), "message": error.detail }),
    )
}

fn protocol_error(request_id: u64, detail: &str) -> Envelope {
    Envelope::new(
        "error",
        request_id,
        json!({ "code": ReasonCode::ProtocolInvalid.as_str(), "message": detail }),
    )
}

fn job_id(payload: &Value, request_id: u64) -> Result<String, Envelope> {
    payload
        .get("jobId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| protocol_error(request_id, "the message has no jobId"))
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let (request_tx, mut request_rx) = mpsc::channel::<String>(16);
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut lock = stdin.lock();
        loop {
            match read_frame(&mut lock, MAX_FRAME_BYTES) {
                Ok(Some(text)) => {
                    if request_tx.blocking_send(text).is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(error) => {
                    // A framing error cannot be answered reliably; stop
                    // instead of reading garbage as messages.
                    tracing::error!("framing error on stdin: {error}");
                    break;
                }
            }
        }
        tracing::info!("stdin closed");
    });

    let out = Outgoing::spawn();
    let (progress_tx, mut progress_rx) = mpsc::channel(64);
    let engine = match Engine::new(&state_path(), progress_tx).await {
        Ok(engine) => engine,
        Err(error) => {
            tracing::error!("cannot start the engine: {error}");
            out.send(error_envelope(0, error)).await;
            return;
        }
    };

    let progress_out = out.clone();
    tokio::spawn(async move {
        while let Some(progress) = progress_rx.recv().await {
            let payload = json!({
                "jobId": progress.job_id,
                "state": progress.state.as_str(),
                "bytes": progress.bytes,
                "total": progress.total,
                "speedBps": progress.speed_bps,
                "connections": progress.connections,
                "reason": progress.reason.map(|r| r.as_str()),
            });
            let kind = if progress.reason.is_some() {
                "event.state"
            } else {
                "event.progress"
            };
            progress_out.try_send(Envelope::new(kind, 0, payload));
        }
    });

    while let Some(text) = request_rx.recv().await {
        let envelope = match protocol::parse_envelope(&text, MAX_FRAME_BYTES) {
            Ok(envelope) => envelope,
            Err(error) => {
                tracing::warn!("rejected a message: {error}");
                out.send(protocol_error(0, &error.to_string())).await;
                continue;
            }
        };
        let request_id = envelope.request_id;
        let kind = envelope.kind;
        let payload = envelope.payload;
        // Only the type and id are logged: never the payload.
        tracing::debug!("request {request_id}: {kind}");

        let response = match kind.as_str() {
            "hello" => Envelope::new(
                "hello",
                request_id,
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "engineVersion": engine::ENGINE_VERSION,
                    "capabilities": {
                        "segmented": true,
                        "resume": true,
                        "cookieConsent": true,
                        "startup": false
                    },
                }),
            ),
            "engine_status" => Envelope::new("engine_status", request_id, engine.status().await),
            "download.prepare" => match serde_json::from_value::<PrepareRequest>(payload) {
                Ok(request) => match engine.prepare(request).await {
                    Ok(value) => Envelope::new("download.prepare", request_id, value),
                    Err(error) => error_envelope(request_id, error),
                },
                Err(error) => {
                    protocol_error(request_id, &format!("invalid prepare payload: {error}"))
                }
            },
            "download.commit" => match job_id(&payload, request_id) {
                Ok(id) => match engine.commit(&id).await {
                    Ok(value) => Envelope::new("download.commit", request_id, value),
                    Err(error) => error_envelope(request_id, error),
                },
                Err(envelope) => envelope,
            },
            "download.pause" => match job_id(&payload, request_id) {
                Ok(id) => match engine.pause(&id).await {
                    Ok(value) => Envelope::new("download.pause", request_id, value),
                    Err(error) => error_envelope(request_id, error),
                },
                Err(envelope) => envelope,
            },
            "download.resume" => match job_id(&payload, request_id) {
                Ok(id) => {
                    let cookies: Option<CookieGrant> = payload
                        .get("cookies")
                        .cloned()
                        .and_then(|value| serde_json::from_value(value).ok());
                    match engine.resume(&id, cookies).await {
                        Ok(value) => Envelope::new("download.resume", request_id, value),
                        Err(error) => error_envelope(request_id, error),
                    }
                }
                Err(envelope) => envelope,
            },
            "download.cancel" => match job_id(&payload, request_id) {
                Ok(id) => match engine.cancel(&id).await {
                    Ok(value) => Envelope::new("download.cancel", request_id, value),
                    Err(error) => error_envelope(request_id, error),
                },
                Err(envelope) => envelope,
            },
            "download.retry" => match job_id(&payload, request_id) {
                Ok(id) => match engine.retry(&id).await {
                    Ok(value) => Envelope::new("download.retry", request_id, value),
                    Err(error) => error_envelope(request_id, error),
                },
                Err(envelope) => envelope,
            },
            "download.list" => match engine.list().await {
                Ok(value) => Envelope::new("download.list", request_id, value),
                Err(error) => error_envelope(request_id, error),
            },
            "download.remove" => match job_id(&payload, request_id) {
                Ok(id) => {
                    let delete_file = payload
                        .get("deleteFile")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    match engine.remove(&id, delete_file).await {
                        Ok(value) => Envelope::new("download.remove", request_id, value),
                        Err(error) => error_envelope(request_id, error),
                    }
                }
                Err(envelope) => envelope,
            },
            "file.open" => match job_id(&payload, request_id) {
                Ok(id) => match engine.reveal(&id, false).await {
                    Ok(value) => Envelope::new("file.open", request_id, value),
                    Err(error) => error_envelope(request_id, error),
                },
                Err(envelope) => envelope,
            },
            "file.show" => match job_id(&payload, request_id) {
                Ok(id) => match engine.reveal(&id, true).await {
                    Ok(value) => Envelope::new("file.show", request_id, value),
                    Err(error) => error_envelope(request_id, error),
                },
                Err(envelope) => envelope,
            },
            "settings.get" => Envelope::new("settings.get", request_id, engine.settings().await),
            "settings.update" => match engine.update_settings(payload).await {
                Ok(value) => Envelope::new("settings.update", request_id, value),
                Err(error) => error_envelope(request_id, error),
            },
            _ => protocol_error(request_id, "unsupported message type"),
        };

        out.send(response).await;
    }

    tracing::info!("request stream finished; exiting");
    // Give the writer thread a moment to flush the last frames.
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
}
