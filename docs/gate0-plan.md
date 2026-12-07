# Gate 0 — feasibility plan

Per PRD section 19.2. This plan names the files, the APIs, the fixture
endpoints and the pass/fail conditions Gate 0 must prove before any UI polish.

## 1. What Gate 0 must prove

| # | Claim | How it is proved |
|---|---|---|
| G0-1 | Chrome/Edge can launch the native host for this extension's origin | Registry key + host manifest, then `hello` over Native Messaging |
| G0-2 | A browser download can be paused, and resumed if handoff fails | `chrome.downloads.pause` / `resume` on a real download, with the state machine persisted |
| G0-3 | A real GET request can be correlated with a download event, and POST/ambiguous cases are skipped | `webRequest` observation compared with `downloads.onCreated` metadata |
| G0-4 | Four range workers produce exactly the file, verified by SHA-256 | `fixtures/server.js` `/range-etag/…` + engine `compute_sha256` |
| G0-5 | A broken connection resumes from durable offsets, not from zero | `/range-reset-after/…` and `/reset-after/…` + SQLite checkpoints |
| G0-6 | A server that ignores Range is not segmented, and stays in the browser | `/no-range/…` preflight (`200 OK`) → `RANGE_UNSUPPORTED` fallback |

## 2. Files

```
native/crates/protocol/src/frame.rs      4-byte length framing, bounded reads
native/crates/protocol/src/messages.rs   envelope versioning, reason codes
native/crates/engine/src/http.rs         preflight + manual redirects + cookies
native/crates/engine/src/validate.rs     Content-Range, validator, If-Range
native/crates/engine/src/segments.rs     range partition
native/crates/engine/src/transfer.rs     writers, checkpoints, retries
native/crates/engine/src/repo.rs         SQLite state + recovery
native/crates/host/src/main.rs           Native Messaging host process
fixtures/server.js                       deterministic fixture server
scripts/register-host.mjs                host manifest + registry registration
extension/src/background/index.ts        handoff state machine
```

## 3. APIs that Gate 0 exercises

**Browser**

- `chrome.runtime.connectNative('com.bdm.host')`
- `chrome.downloads.onCreated`, `pause`, `resume`, `cancel`, `search`, `open`, `show`
- `chrome.webRequest.onBeforeRequest` (optional permission; metadata only)
- `chrome.permissions.request`, `chrome.cookies.getAll` (site-scoped consent)
- `chrome.storage.local` for handoff records (service worker may suspend)

**Engine (Native Messaging, protocol version 1)**

- `hello`, `engine_status`
- `download.prepare` → durably inserts a `prepared` job, returns `jobId`
- `download.commit` → starts the transfer (idempotent)
- `download.pause`, `download.resume`, `download.cancel`, `download.retry`
- `download.list`, `download.remove`
- `event.progress`, `event.state` (≤ 4/s per job)

**HTTP**

- Preflight: `GET` with `Range: bytes=0-0`, `Accept-Encoding: identity`
- Workers: `GET` with `Range: bytes=start-end` and a strong `If-Range`
- Validation: status `206`, `Content-Range` start/end/total, `Content-Length`,
  ETag equality, actual bytes written

## 4. Fixture endpoints (fixtures/server.js)

| Endpoint | Purpose |
|---|---|
| `/range-etag/<size>` | Correct 206 + strong ETag |
| `/range-lastmod/<size>` | Correct 206, no ETag, strong Last-Modified |
| `/no-range/<size>` | Range ignored, `200 OK` |
| `/bad-content-range/<size>` | 206 with an off-by-one `Content-Range` |
| `/changed-etag/<size>` | ETag changes; a stale `If-Range` gets `200` |
| `/changed-size/<size>` | Total length changes between requests |
| `/head-unsupported/<size>` | `HEAD` → 405, `GET` ranges work |
| `/redirect-same/<size>`, `/redirect-cross/<size>` | Same-origin and cross-origin redirects |
| `/cookie/<size>` | 401 without `Cookie: session=ok` |
| `/status/<code>[/<retry-after>]` | 401/403/404/416/429/500/503 |
| `/reset-after/<size>/<bytes>` | Connection reset after N bytes |
| `/range-reset-after/<size>/<bytes>` | 206 that dies after N bytes (resume) |
| `/throttle/<size>/<bps>` | Per-connection throttle (parallelism comparison) |
| `/chunked/<size>` | No `Content-Length` |
| `/disposition/<size>/<n>` | Unicode and hostile filenames |
| `/empty`, `/sha256/<size>`, `/stats` | Empty file, expected digest, request counts |

Content is offset-addressable, so any range of a path is identical to the
same bytes of the whole file: `/sha256/<size>` returns the expected digest.

## 5. Pass/fail conditions

| Check | Pass |
|---|---|
| Framing | Round-trips; truncation, oversize declarations and invalid UTF-8 are errors |
| Envelope | Wrong `protocol_version` and unknown `type` are rejected |
| Partition | No gaps, no overlaps, exact coverage, no overflow at `u64::MAX` |
| Content-Range | Malformed values rejected; `200 OK` never appended |
| Validator | Weak ETags never used for `If-Range`; `Last-Modified` only when ≥ 60 s older than `Date` |
| Filenames | `../`, reserved device names, control characters and trailing dots removed |
| SSRF | Loopback/private/link-local/metadata addresses blocked in automatic mode |
| Transfer | Final SHA-256 equals `/sha256/<size>`; a reset resumes from durable offsets |
| Recovery | Reopening the database pauses interrupted jobs and reproduces committed bytes |
| Handoff | Every failure before `cancel` resumes the browser item; a duplicate event creates no second job |
| Native Messaging | `stdout` carries frames only; logs go to `stderr` |

## 6. Environment note

This machine has no C toolchain and no MSVC Windows SDK, so:

- SQLite comes from the OS (`winsqlite3.dll`, SQLite 3.43.2) through a small
  FFI layer instead of `rusqlite` bundled with C;
- TLS uses the Windows SChannel stack (`native-tls`) instead of `rustls`,
  because `ring` needs a C toolchain.

Both changes keep certificate validation, range validation and durability
semantics intact; they are recorded in `docs/limitations.md`.
