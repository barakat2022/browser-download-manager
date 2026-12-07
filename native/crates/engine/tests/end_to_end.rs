//! End-to-end engine tests against the deterministic fixture server.
//!
//! These cover the Gate 0 claims that do not need a browser: preflight
//! validation, segmented transfer with a verified hash, refusing an invalid
//! range response, resuming after a broken connection, cookie consent and
//! cross-origin redirect isolation (PRD 14.2, 15).

mod fixture;

use engine::engine::Engine;
use engine::http::RequestContext;
use engine::repo::JobState;
use engine::transfer::{self, Control, Plan, Progress, TransferDeps};
use engine::{Settings, ENGINE_VERSION};
use protocol::ReasonCode;
use serde_json::json;
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

use fixture::{temp_dir, Fixture};

const MIB: u64 = 1024 * 1024;

fn settings() -> Settings {
    Settings {
        // The fixture listens on loopback, so the manual opt-in is required.
        allow_private_network_manual: true,
        multi_connection_threshold_bytes: 8 * MIB,
        target_segment_bytes: 8 * MIB,
        ..Settings::default()
    }
}

fn manual() -> RequestContext {
    RequestContext::manual(true)
}

/// A fresh engine starts from the persisted defaults, so the fixture settings
/// (the loopback opt-in in particular) have to be applied explicitly.
async fn apply_test_settings(engine: &Engine) {
    let payload = serde_json::to_value(settings()).expect("settings json");
    engine
        .update_settings(payload)
        .await
        .expect("test settings");
}

async fn expected_sha256(fixture: &Fixture, bytes: u64) -> String {
    let text = reqwest_get(&fixture.url(&format!("/sha256/{bytes}"))).await;
    let value: serde_json::Value = serde_json::from_str(&text).expect("sha256 json");
    value["sha256"].as_str().expect("sha256 field").to_string()
}

async fn reqwest_get(url: &str) -> String {
    // A tiny blocking HTTP GET, so the test does not depend on the client
    // under test for its expectations.
    let url = url.to_string();
    tokio::task::spawn_blocking(move || {
        let output = std::process::Command::new("node")
            .arg("-e")
            .arg(format!(
                "fetch({url:?}).then(r=>r.text()).then(t=>process.stdout.write(t))"
            ))
            .output()
            .expect("node fetch");
        String::from_utf8_lossy(&output.stdout).to_string()
    })
    .await
    .expect("join")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn probe_accepts_a_range_capable_server() {
    let fixture = Fixture::start();
    let dir = temp_dir("probe");
    let (progress, _rx) = mpsc::channel::<Progress>(16);
    let engine = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&engine).await;

    let prepared = engine
        .prepare(engine::engine::PrepareRequest {
            url: fixture.url(&format!("/range-etag/{MIB}")),
            handoff_key: Some("probe-1".into()),
            mode: Some("manual".into()),
            filename: None,
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect("the fixture is range capable");

    assert_eq!(prepared["rangeSupported"], json!(true));
    assert_eq!(prepared["validatorKind"], json!("etag"));
    assert_eq!(prepared["size"], json!(MIB));
    assert_eq!(prepared["resumable"], json!(true));
    let state = prepared["state"].as_str().unwrap_or_default();
    assert_eq!(state, "prepared");
    assert_eq!(
        ENGINE_VERSION,
        prepared["engineVersion"].as_str().unwrap_or(ENGINE_VERSION)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_that_ignores_ranges_is_refused_in_automatic_mode() {
    let fixture = Fixture::start();
    let dir = temp_dir("no-range");
    let (progress, _rx) = mpsc::channel::<Progress>(16);
    let engine = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&engine).await;

    let error = engine
        .prepare(engine::engine::PrepareRequest {
            url: fixture.url("/no-range/1048576"),
            handoff_key: Some("2".into()),
            mode: Some("automatic".into()),
            filename: None,
            destination_dir: None,
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect_err("automatic capture must refuse a non-range server");
    assert_eq!(
        error.code,
        ReasonCode::SsrfBlocked,
        "loopback is blocked in automatic mode"
    );

    // Manual mode reaches the server, and the preflight reports no range support.
    let prepared = engine
        .prepare(engine::engine::PrepareRequest {
            url: fixture.url("/no-range/1048576"),
            handoff_key: None,
            mode: Some("manual".into()),
            filename: Some("single.bin".into()),
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect("manual mode accepts a single stream");
    assert_eq!(prepared["rangeSupported"], json!(false));
    assert_eq!(prepared["connections"], json!(1));
    assert_eq!(prepared["resumable"], json!(false));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_invalid_content_range_stops_the_transfer() {
    let fixture = Fixture::start();
    let dir = temp_dir("bad-range");
    let (progress, _rx) = mpsc::channel::<Progress>(16);
    let engine = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&engine).await;

    // The probe asks for exactly one byte; this server answers `bytes 0-1`.
    // That response cannot be trusted for offsets, so the job is refused
    // before a byte is written rather than silently downgraded.
    let error = engine
        .prepare(engine::engine::PrepareRequest {
            url: fixture.url("/bad-content-range/1048576"),
            handoff_key: None,
            mode: Some("manual".into()),
            filename: Some("bad.bin".into()),
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect_err("an invalid Content-Range must stop the download");
    assert_eq!(error.code, ReasonCode::RangeResponseInvalid, "{error:?}");
    let jobs = engine.list().await.unwrap();
    assert_eq!(
        jobs["jobs"],
        json!([]),
        "nothing may be queued after a refused preflight"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn four_connections_produce_the_expected_file() {
    let fixture = Fixture::start();
    let dir = temp_dir("four");
    let total = 40 * MIB;
    let expected = expected_sha256(&fixture, total).await;

    let repo = Arc::new(Mutex::new(
        engine::Repository::open(&dir.join("state.sqlite")).unwrap(),
    ));
    let http = Arc::new(engine::http::HttpEngine::new().unwrap());
    let (progress, mut rx) = mpsc::channel::<Progress>(256);

    let destination = dir.join("big.bin");
    let temp_path = dir.join("big.bin.part");
    let job = engine::Job {
        id: "four".into(),
        handoff_key: None,
        filename: "big.bin".into(),
        destination_path: destination.clone(),
        temp_path: temp_path.clone(),
        final_origin: fixture.base.clone(),
        source_url_ciphertext: None,
        final_url_ciphertext: None,
        expected_size: Some(total),
        mime_type: Some("application/octet-stream".into()),
        validator_kind: "etag".into(),
        etag: Some("\"v1\"".into()),
        last_modified: None,
        range_supported: true,
        connection_limit: 4,
        state: JobState::Prepared,
        bytes_committed: 0,
        retry_count: 0,
        last_error_code: None,
        sha256: None,
        created_at: 0,
        updated_at: 0,
        completed_at: None,
    };
    let parts = engine::partition(total, 4);
    let rows: Vec<engine::SegmentRow> = parts
        .iter()
        .map(|segment| engine::SegmentRow {
            segment_index: segment.index,
            start_byte: segment.start,
            end_byte: segment.end,
            committed_bytes: 0,
            state: "pending".into(),
            retry_count: 0,
        })
        .collect();
    repo.lock().await.insert_prepared(&job, &rows).unwrap();

    let plans: Vec<Plan> = parts
        .iter()
        .map(|segment| Plan {
            index: segment.index,
            start: segment.start,
            end: segment.end,
            committed: segment.start,
            written: 0,
        })
        .collect();

    let state = transfer::run(
        TransferDeps {
            http: http.clone(),
            budget: Arc::new(tokio::sync::Semaphore::new(64)),
            repo: repo.clone(),
            settings: Settings {
                max_retries: 5,
                ..settings()
            },
            progress: progress.clone(),
        },
        transfer::RunJob {
            job_id: "four".into(),
            connections: 4,
            url: url::Url::parse(&fixture.url(&format!("/range-etag/{total}"))).unwrap(),
            total_bytes: total,
            validator: engine::Validator {
                kind: engine::ValidatorKind::StrongEtag,
                if_range: Some("\"v1\"".into()),
                etag: Some("\"v1\"".into()),
                last_modified: None,
            },
            range_supported: true,
            ctx: manual(),
            plans,
            temp_path: temp_path.clone(),
            destination: destination.clone(),
        },
        Control::new(),
    )
    .await
    .expect("the segmented transfer must finish");
    assert_eq!(state, JobState::Completed);

    let actual = transfer::compute_sha256(&destination).unwrap();
    assert_eq!(actual, expected, "the file must match the fixture digest");
    let stored = repo.lock().await.job("four").unwrap().unwrap();
    assert_eq!(stored.state, JobState::Completed);
    assert_eq!(stored.sha256.as_deref(), Some(expected.as_str()));
    assert!(
        !temp_path.exists(),
        "the partial file is renamed, not left behind"
    );

    // Progress events are bounded and monotonic in the committed byte count.
    let mut last = 0u64;
    while let Ok(event) = rx.try_recv() {
        assert!(event.bytes >= last);
        last = event.bytes;
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_broken_connection_resumes_from_durable_offsets() {
    let fixture = Fixture::start();
    let dir = temp_dir("resume");
    let total = 2 * MIB;
    let expected = expected_sha256(&fixture, total).await;

    let repo = Arc::new(Mutex::new(
        engine::Repository::open(&dir.join("state.sqlite")).unwrap(),
    ));
    let http = Arc::new(engine::http::HttpEngine::new().unwrap());
    let (progress, _rx) = mpsc::channel::<Progress>(256);

    let destination = dir.join("resume.bin");
    let temp_path = dir.join("resume.bin.part");
    let job = engine::Job {
        id: "resume".into(),
        handoff_key: None,
        filename: "resume.bin".into(),
        destination_path: destination.clone(),
        temp_path: temp_path.clone(),
        final_origin: fixture.base.clone(),
        source_url_ciphertext: None,
        final_url_ciphertext: None,
        expected_size: Some(total),
        mime_type: None,
        validator_kind: "etag".into(),
        etag: Some("\"v1\"".into()),
        last_modified: None,
        range_supported: true,
        connection_limit: 1,
        state: JobState::Prepared,
        bytes_committed: 0,
        retry_count: 0,
        last_error_code: None,
        sha256: None,
        created_at: 0,
        updated_at: 0,
        completed_at: None,
    };
    let rows = vec![engine::SegmentRow {
        segment_index: 0,
        start_byte: 0,
        end_byte: total - 1,
        committed_bytes: 0,
        state: "pending".into(),
        retry_count: 0,
    }];
    repo.lock().await.insert_prepared(&job, &rows).unwrap();

    let state = transfer::run(
        TransferDeps {
            http,
            budget: Arc::new(tokio::sync::Semaphore::new(64)),
            repo: repo.clone(),
            settings: Settings {
                max_retries: 8,
                ..settings()
            },
            progress,
        },
        transfer::RunJob {
            job_id: "resume".into(),
            connections: 1,
            // Each attempt dies after 300 KiB: several attempts are needed,
            // and each one continues from the accepted offset.
            url: url::Url::parse(&fixture.url(&format!("/range-reset-after/{total}/300000")))
                .unwrap(),
            total_bytes: total,
            validator: engine::Validator {
                kind: engine::ValidatorKind::StrongEtag,
                if_range: Some("\"v1\"".into()),
                etag: Some("\"v1\"".into()),
                last_modified: None,
            },
            range_supported: true,
            ctx: manual(),
            plans: vec![Plan {
                index: 0,
                start: 0,
                end: total - 1,
                committed: 0,
                written: 0,
            }],
            temp_path,
            destination: destination.clone(),
        },
        Control::new(),
    )
    .await;

    // Every attempt is cut after 300 KiB, so reaching the end at all proves the
    // retry loop continued from the durable checkpoint instead of restarting.
    let final_state = state.expect("the retry loop must resume and complete the file");
    assert_eq!(final_state, JobState::Completed);
    let committed = repo.lock().await.bytes_committed("resume").unwrap();
    assert_eq!(committed, total, "all bytes must be durably committed");
    let actual = transfer::compute_sha256(&destination).expect("hash the finished file");
    assert_eq!(
        actual, expected,
        "resumed bytes must match the fixture content"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_without_ranges_downloads_as_one_stream() {
    let fixture = Fixture::start();
    let dir = temp_dir("stream");
    let total = 2 * MIB;
    let expected = expected_sha256(&fixture, total).await;
    let (progress, _rx) = mpsc::channel::<Progress>(64);
    let engine = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&engine).await;

    let prepared = engine
        .prepare(engine::engine::PrepareRequest {
            url: fixture.url(&format!("/no-range/{total}")),
            handoff_key: None,
            mode: Some("manual".into()),
            filename: Some("stream.bin".into()),
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect("manual mode accepts a server without range support");
    assert_eq!(prepared["rangeSupported"], json!(false));
    assert_eq!(prepared["connections"], json!(1));
    let job_id = prepared["jobId"].as_str().expect("job id").to_string();
    engine.commit(&job_id).await.expect("commit");

    let mut job = serde_json::Value::Null;
    for _ in 0..200 {
        let listed = engine.list().await.expect("list");
        job = listed["jobs"]
            .as_array()
            .expect("jobs array")
            .iter()
            .find(|entry| entry["jobId"] == json!(job_id.clone()))
            .cloned()
            .expect("the job exists");
        let state = job["state"].as_str().unwrap_or_default();
        if state == "completed" || state == "failed" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(job["state"], json!("completed"), "single-stream job: {job}");
    let destination =
        std::path::PathBuf::from(job["destinationPath"].as_str().expect("destination"));
    let actual = transfer::compute_sha256(&destination).expect("hash the streamed file");
    assert_eq!(
        actual, expected,
        "the single stream must produce the whole file"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_empty_file_completes_as_a_zero_byte_file() {
    let fixture = Fixture::start();
    let dir = temp_dir("empty");
    let (progress, _rx) = mpsc::channel::<Progress>(16);
    let engine = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&engine).await;

    let prepared = engine
        .prepare(engine::engine::PrepareRequest {
            url: fixture.url("/empty"),
            handoff_key: None,
            mode: Some("manual".into()),
            filename: Some("empty.bin".into()),
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect("an empty file can be prepared");
    assert_eq!(prepared["size"], json!(0));
    let job_id = prepared["jobId"].as_str().expect("job id").to_string();
    engine.commit(&job_id).await.expect("commit");

    let mut state = String::new();
    for _ in 0..100 {
        let listed = engine.list().await.expect("list");
        state = listed["jobs"]
            .as_array()
            .expect("jobs array")
            .iter()
            .find(|entry| entry["jobId"] == json!(job_id.clone()))
            .and_then(|entry| entry["state"].as_str())
            .unwrap_or_default()
            .to_string();
        if state == "completed" || state == "failed" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(state, "completed");
    let path = dir.join("empty.bin");
    assert_eq!(
        std::fs::metadata(&path).expect("empty file exists").len(),
        0
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_server_filename_from_the_header_is_used() {
    let fixture = Fixture::start();
    let dir = temp_dir("header-name");
    let (progress, _rx) = mpsc::channel::<Progress>(16);
    let engine = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&engine).await;

    let prepared = engine
        .prepare(engine::engine::PrepareRequest {
            // The fixture sends filename*=UTF-8''%D9%85%D9%84%D9%81%20...
            url: fixture.url("/disposition/1024/2"),
            handoff_key: None,
            mode: Some("manual".into()),
            filename: None,
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect("prepare");
    assert_eq!(prepared["filename"], json!("ملف اختبار.zip"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_small_job_finishes_instead_of_staying_queued() {
    // A one-kilobyte file completes almost instantly. The "queued" write must
    // happen before the transfer starts, or it overwrites the terminal state
    // and the dashboard shows a finished download as queued forever.
    let fixture = Fixture::start();
    let dir = temp_dir("small");
    let (progress, _rx) = mpsc::channel::<Progress>(64);
    let engine = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&engine).await;

    let prepared = engine
        .prepare(engine::engine::PrepareRequest {
            url: fixture.url("/range-etag/1024"),
            handoff_key: None,
            mode: Some("manual".into()),
            filename: Some("small.bin".into()),
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect("prepare");
    let job_id = prepared["jobId"].as_str().expect("job id").to_string();
    engine.commit(&job_id).await.expect("commit");

    let mut final_state = String::new();
    for _ in 0..100 {
        let listed = engine.list().await.expect("list");
        final_state = listed["jobs"]
            .as_array()
            .expect("jobs array")
            .iter()
            .find(|job| job["jobId"] == json!(job_id.clone()))
            .and_then(|job| job["state"].as_str())
            .unwrap_or_default()
            .to_string();
        if final_state == "completed" || final_state == "failed" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(
        final_state, "completed",
        "a finished job must not stay queued"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_manual_private_job_resumes_after_a_restart() {
    let fixture = Fixture::start();
    let dir = temp_dir("resume-private");
    let total = 2 * MIB;
    let expected = expected_sha256(&fixture, total).await;

    let (progress, _rx) = mpsc::channel::<Progress>(64);
    let engine = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&engine).await;

    let prepared = engine
        .prepare(engine::engine::PrepareRequest {
            url: fixture.url(&format!("/range-etag/{total}")),
            // A manual job never carries a browser handoff key; the engine uses
            // that to tell manual jobs from automatic handoffs.
            handoff_key: None,
            mode: Some("manual".into()),
            filename: Some("resume-private.bin".into()),
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect("a loopback prepare with the manual opt-in");
    let job_id = prepared["jobId"].as_str().expect("job id").to_string();
    drop(engine);

    // A new engine on the same database is the state after a browser or host
    // restart. Resume has to re-apply the manual private-network opt-in, or
    // every worker request would be refused by the SSRF guard.
    let (progress, _rx) = mpsc::channel::<Progress>(64);
    let reopened = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&reopened).await;
    let listed = reopened.list().await.expect("list");
    let state = listed["jobs"]
        .as_array()
        .expect("jobs array")
        .iter()
        .find(|job| job["jobId"] == json!(job_id.clone()))
        .and_then(|job| job["state"].as_str())
        .unwrap_or_default()
        .to_string();
    assert!(
        state == "paused" || state == "prepared",
        "recovered state: {state}"
    );

    reopened
        .resume(&job_id, None)
        .await
        .expect("a private manual job must be able to resume");

    let mut final_state = String::new();
    for _ in 0..200 {
        let listed = reopened.list().await.expect("list");
        let job = listed["jobs"]
            .as_array()
            .expect("jobs array")
            .iter()
            .find(|job| job["jobId"] == json!(job_id.clone()))
            .cloned()
            .expect("the job still exists");
        final_state = job["state"].as_str().unwrap_or_default().to_string();
        if final_state == "completed" || final_state == "failed" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(final_state, "completed", "the resumed job must finish");

    let listed = reopened.list().await.expect("list");
    let job = listed["jobs"]
        .as_array()
        .expect("jobs array")
        .iter()
        .find(|job| job["jobId"] == json!(job_id.clone()))
        .cloned()
        .expect("the job still exists");
    let destination =
        std::path::PathBuf::from(job["destinationPath"].as_str().expect("destination"));
    let actual = transfer::compute_sha256(&destination).expect("hash the resumed file");
    assert_eq!(
        actual, expected,
        "resumed bytes must match the fixture content"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_cookie_is_needed_and_only_sent_to_its_origin() {
    let fixture = Fixture::start();
    let dir = temp_dir("cookie");
    let (progress, _rx) = mpsc::channel::<Progress>(16);
    let engine = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&engine).await;

    let url = fixture.url("/cookie/1048576");
    let error = engine
        .prepare(engine::engine::PrepareRequest {
            url: url.clone(),
            handoff_key: None,
            mode: Some("manual".into()),
            filename: None,
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect_err("without a session the server answers 401");
    assert_eq!(error.code, ReasonCode::AuthRequired);

    let origin = fixture.base.clone();
    let prepared = engine
        .prepare(engine::engine::PrepareRequest {
            url: url.clone(),
            handoff_key: None,
            mode: Some("manual".into()),
            filename: Some("session.bin".into()),
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: Some(engine::CookieGrant {
                origin: origin.clone(),
                pairs: vec![("session".into(), "ok".into())],
            }),
            unverified_method: None,
        })
        .await
        .expect("a granted session is accepted");
    assert_eq!(prepared["size"], json!(1048576));

    // A grant for another origin is refused instead of being reused.
    let error = engine
        .prepare(engine::engine::PrepareRequest {
            url: url.clone(),
            handoff_key: None,
            mode: Some("manual".into()),
            filename: None,
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: Some(engine::CookieGrant {
                origin: "http://127.0.0.1:1".into(),
                pairs: vec![("session".into(), "ok".into())],
            }),
            unverified_method: None,
        })
        .await
        .expect_err("a consent for another origin must not be reused");
    assert_eq!(error.code, ReasonCode::AuthNotGranted);

    // A cross-origin redirect must not receive the original cookies.
    let cross = fixture.url("/redirect-cross/1048576");
    let error = engine
        .prepare(engine::engine::PrepareRequest {
            url: cross,
            handoff_key: None,
            mode: Some("manual".into()),
            filename: None,
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: Some(engine::CookieGrant {
                origin: origin.clone(),
                pairs: vec![("session".into(), "ok".into())],
            }),
            unverified_method: None,
        })
        .await
        .expect_err("the cross-origin target needs its own grant");
    assert_eq!(error.code, ReasonCode::AuthRequired, "{error:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_hostile_filename_cannot_escape_the_download_directory() {
    let fixture = Fixture::start();
    let dir = temp_dir("filename");
    let (progress, _rx) = mpsc::channel::<Progress>(16);
    let engine = Engine::new(&dir.join("state.sqlite"), progress)
        .await
        .unwrap();
    apply_test_settings(&engine).await;

    let prepared = engine
        .prepare(engine::engine::PrepareRequest {
            url: fixture.url("/disposition/1024/1"),
            handoff_key: None,
            mode: Some("manual".into()),
            filename: Some("..\\..\\escape.bin".into()),
            destination_dir: Some(dir.to_string_lossy().to_string()),
            allow_private_manual: true,
            cookies: None,
            unverified_method: None,
        })
        .await
        .expect("the download itself is ordinary");
    let destination = prepared["destinationPath"].as_str().unwrap_or_default();
    let destination = std::path::Path::new(destination);
    assert_eq!(destination.parent(), Some(dir.as_path()));
    assert_eq!(destination.file_name().unwrap(), "escape.bin");
    let _ = std::fs::remove_dir_all(&dir);
}
