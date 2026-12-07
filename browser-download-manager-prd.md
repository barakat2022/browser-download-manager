# Product Requirements Document (PRD)

## Project: Browser Download Manager with Native Multi-Connection Engine

**Document status:** Ready for engineering planning  
**Version:** 1.0  
**Date:** 2 December 2026  
**Working product name:** TBD  
**Initial platform:** Windows 10/11 (64-bit), Google Chrome 120+ and Microsoft Edge 120+ desktop  
**Product type:** Browser extension + locally installed native download engine  
**Primary language:** Arabic and English (RTL/LTR)

---

## 1. Executive Summary

Build a browser-integrated download manager that can take over eligible downloads initiated in Chrome and Edge, transfer them through a dedicated local engine, and provide a full download-management experience.

The engine must support:

- Multiple parallel HTTP byte-range requests for eligible files.
- Persistent, safe resume after connection loss, temporary server errors, engine/browser restart, or user pause.
- Automatic retry with bounded backoff.
- Real-time speed, progress, ETA, connection count, and detailed failure information.
- Queue management, speed limits, duplicate-name handling, and a configurable download directory.
- A conservative handoff process that returns unsupported downloads to the browser instead of silently breaking them.

This is **not** a promise to make every download faster. The product can use the available connection more efficiently only when the remote server, URL, authentication context, and network path allow it. Parallel connections do not increase the user's ISP bandwidth cap. Some servers throttle or reject parallel range requests; some downloads cannot safely be replayed outside the browser.

The browser extension is the integration and UI layer. A Rust native host is responsible for network transfer, file writing, durable state, and recovery. The application is local-first: no account, cloud service, or upload of downloaded files is required.

## 2. Product Goals

### 2.1 Primary goals

1. **Reliable download handoff:** Capture eligible browser downloads without losing the user's original download if handoff fails.
2. **Real acceleration where possible:** Use validated HTTP range requests and bounded parallelism to improve throughput on servers that support it.
3. **Real resume:** Persist completed byte ranges and safely continue only when the remote resource can be proven unchanged.
4. **Clear control:** Make every active download visible and controllable from one dashboard.
5. **Low resource use:** Stream data to disk with bounded buffers; never load an entire file into RAM.
6. **Privacy and security:** Request the minimum browser permissions, never collect page content or general browsing history, and never log credentials or full signed URLs.

### 2.2 Secondary goals

- Arabic/English UI with correct RTL/LTR behavior.
- Context-menu action for downloading a direct link with the manager.
- Notifications for completion and important failures.
- A detailed diagnostics view that helps explain why a download used one connection, fell back to Chrome, or could not resume.

### 2.3 Non-goals for v1

- Downloading or decrypting DRM-protected media.
- Capturing HLS, DASH, or general streaming playback traffic.
- Reconstructing browser-generated `blob:` or `data:` downloads.
- Replaying POST/form submissions or arbitrary request bodies.
- Bypassing CAPTCHA, anti-bot, paywall, account, or rate-limit protections.
- Guaranteeing higher speed for every URL.
- Replacing Chrome/Edge Safe Browsing, antivirus, or enterprise download controls.
- Cloud synchronization, user accounts, mobile support, macOS, or Linux.
- Torrent, FTP, or peer-to-peer downloads.

## 3. Target Users and Core Use Cases

### Primary user

A desktop user who regularly downloads large files from websites and wants better speed, visible progress, queue control, and dependable resume after network interruptions.

### Core use cases

1. A user clicks a normal HTTP/HTTPS file link. The extension identifies the request as an eligible GET download, pauses the browser transfer, validates the resource, and hands it to the native engine.
2. A user pastes a direct HTTP/HTTPS file URL into the manager and starts a download.
3. A user right-clicks a direct link and selects **Download with Manager**.
4. A download loses its internet connection. The engine checkpoints progress, waits with bounded retry behavior, and resumes from safe byte offsets when the connection returns.
5. A user pauses a download, closes the browser, and later opens the browser again. The saved job is restored and can resume after the native host reconnects, provided the URL/session is still valid.
6. A user sees that a server does not support safe range downloading. The extension keeps or returns the job to Chrome and explains why.
7. A user wants to download from a login-protected site. The extension requests optional, site-scoped cookie access only after the user explicitly chooses to share that site's session with the manager.

## 4. Technical Reality and Product Contract

The product must be designed around the real limitations of browser extensions and HTTP servers.

### 4.1 Browser downloads are not universally replaceable

Chrome's `downloads` API can observe downloads and supports pause, resume, cancel, and programmatic download operations. Its `DownloadItem` exposes useful fields such as URL, final URL, referrer, filename, MIME type, size, danger state, and progress. It does not expose a general-purpose request ID, HTTP method, POST body, or all original request headers. `onCreated` fires when a download begins; it is not a blocking interception hook.

Manifest V3 also does not give ordinary extensions unrestricted blocking access to network requests. The standard `webRequest` API can observe eligible requests when the extension has the necessary host access, but `webRequestBlocking` is unavailable to ordinary MV3 extensions. The product must not pretend it can transparently replace every browser request.

**Product consequence:** automatic capture is best-effort and conservative. The extension may only take over a download when it can correlate a browser download with one unique observed GET request and the engine can validate the resource with byte ranges and a usable stable validator. If matching is missing or ambiguous, or the resource cannot be safely segmented/resumed, the download stays in Chrome. Manual mode may offer a one-stream transfer with an explicit resume limitation.

### 4.2 HTTP range support is conditional

An HTTP server may ignore a `Range` request. A valid partial response normally uses status `206 Partial Content` and a matching `Content-Range` header. The engine must inspect the response and must not append a full `200 OK` response to an existing partial file.

For safe multi-connection transfer, each worker must fetch a precisely defined byte range from the same representation. The engine must validate `Content-Range`, total length, validators, and actual bytes received.

### 4.3 Resume requires representation validation

A partial file must not be combined with a newer or different version of the resource. Prefer a strong ETag and use `If-Range`/conditional validation when resuming. A weak ETag is not a safe `If-Range` validator. A Last-Modified date may only be used when it qualifies as a strong validator under HTTP semantics. If the engine cannot establish that the resource is unchanged, it must restart from byte zero or ask the user; it must never silently mix versions.

### 4.4 Native engine installation is required

A browser extension cannot independently run a high-throughput native downloader or write arbitrary files outside browser-managed APIs. The user must install a companion native host. Chrome/Edge Native Messaging launches the registered host and exchanges small JSON messages over standard input/output. It is a control channel, not a file-data channel.

### 4.5 Browser security checks must not be bypassed silently

Downloads marked dangerous, accepted-after-warning, blocked, suspicious, scanning, policy-controlled, or still undergoing a browser security decision must remain in the browser. Native-managed downloads do not automatically inherit Chrome's full download reputation/scanning workflow. The extension must not auto-take over such downloads.

---

## 5. Supported Download Matrix

| Download type | v1 behavior | Notes |
|---|---|---|
| Direct HTTP/HTTPS GET, range-capable, stable validator | Automatic takeover when capture permissions and matching are available | Multi-connection and resumable |
| Direct HTTP/HTTPS GET, range-capable, no stable validator | Automatic mode keeps it in Chrome; manual mode may use one stream | No safe cross-session resume or segmented transfer without a validator |
| HTTP/HTTPS GET, server ignores Range | Keep in Chrome in automatic mode | Manual mode may offer single-stream download with restart-from-zero warning |
| GET with ordinary session cookies | Supported only after explicit site-scoped cookie-sharing consent | No credential persistence or logging |
| GET requiring arbitrary Authorization/custom headers | Browser fallback | Do not harvest arbitrary headers in v1 |
| POST/form/file response | Browser fallback | Do not capture or replay request bodies |
| `blob:`, `data:`, `filesystem:`, `javascript:`, browser-internal URLs | Browser fallback | Not a direct resource URL |
| HLS/DASH/video streaming | Not supported | Not a file-download takeover use case |
| Incognito/private browsing | Never auto-capture in v1 | Preserve private-mode expectations |
| Dangerous, blocked, suspicious, or enterprise-controlled item | Browser only | Preserve browser safety and policy behavior |
| Redirect to another origin | Follow only under strict credential rules | Never forward cookies/authorization across origins automatically |
| Localhost, private IP, link-local, or metadata IP | Block from automatic native fetching | Prevent a webpage from turning the native host into an SSRF primitive |

The extension must display a clear reason for fallback where possible; it must not show a misleading error for a download that Chrome handles successfully.

## 6. Product Modes

### 6.1 Automatic Capture (opt-in)

- Disabled until the user explicitly enables it.
- Requires optional `webRequest` permission and optional host access for the relevant sites. A global auto-capture setting may request broad HTTP/HTTPS host access, but the permission prompt must explain why it is needed.
- Observes request metadata only for correlation: URL, method, timestamp, referrer, initiator, and request type. It must not persist general browsing history or capture page bodies.
- Correlates a Chrome `DownloadItem` to a unique GET request using exact URL, referrer where available, and a short time window. Because the downloads API does not expose the network request ID or method, ambiguous/no-match cases must fall back to Chrome.
- Never takes over POST requests, unknown-method downloads, browser-initiated internal items, downloads from other extensions, incognito downloads, or dangerous/policy-controlled items.
- Immediately attempts to pause an eligible browser download. If the pause fails, the item completes, the native host is unavailable, or preflight fails, resume/leave the original browser download.
- The original browser download must not be cancelled until the native engine has durably created the job and acknowledged acceptance.

### 6.2 Manual Download

The user may:

- Paste a direct HTTP/HTTPS URL into the manager.
- Use a page link context-menu command: **Download with Manager**.
- Choose the output filename and destination folder.

Manual mode is an explicit user action. It may accept direct URLs that automatic mode would leave alone, but it must still validate protocol, redirects, range semantics, TLS, and local-network safety. POST bodies are not supported.

### 6.3 Browser Fallback

If any eligibility, authentication, range, permission, or engine condition cannot be satisfied, the product must return control to Chrome/Edge. The fallback path must be visible in diagnostics and must not silently discard the original transfer.

---

## 7. Functional Requirements

Priority definitions: **P0 = required for first usable release**, **P1 = important**, **P2 = later enhancement**.

### 7.1 Extension and browser integration

- **EXT-001 (P0):** Support Chrome and Edge desktop using Manifest V3.
- **EXT-002 (P0):** Detect browser download events using `chrome.downloads` APIs.
- **EXT-003 (P0):** Provide an automatic-capture toggle that is off until setup is complete and the user opts in.
- **EXT-004 (P0):** Implement the conservative handoff state machine: `detected → eligibility_check → pause_requested → paused → engine_prepare → engine_accepted → browser_cancelled → managed`.
- **EXT-005 (P0):** Any failure before engine acceptance must resume or leave the original browser download intact.
- **EXT-006 (P0):** Skip items unless the latest danger state is explicitly `safe` or `deepScannedSafe`; never take over `accepted`, suspicious, blocked, scanning, or policy-controlled items; skip incognito items.
- **EXT-007 (P0):** Ignore downloads created by this extension during fallback to avoid interception loops.
- **EXT-008 (P0):** Provide a context-menu action for direct links.
- **EXT-009 (P0):** Persist extension settings and handoff state; do not rely on service-worker globals.
- **EXT-010 (P1):** Show a badge count for active and failed tasks.
- **EXT-011 (P1):** Completion/failure notifications with user-controlled toggle.
- **EXT-012 (P1):** Provide per-domain exclusions and a one-click **Always use browser for this site** option.

### 7.2 Native engine and transfer

- **ENG-001 (P0):** Accept only validated HTTP/HTTPS GET jobs in v1.
- **ENG-002 (P0):** Reject URL schemes other than HTTP/HTTPS, embedded username/password, malformed hostnames, and prohibited address ranges for automatic capture.
- **ENG-003 (P0):** Resolve DNS and reject loopback, private, link-local, multicast, unspecified, reserved, and cloud metadata addresses for automatic capture. Revalidate redirects and DNS resolutions to resist DNS rebinding. Manual private-network downloads may be considered later behind an explicit advanced warning.
- **ENG-004 (P0):** Perform a bounded metadata/preflight operation. Use HEAD when useful, but do not assume HEAD is supported or authoritative. Use a small `Range: bytes=0-0` GET to verify range support and inspect `206`, `Content-Range`, total length, ETag, Last-Modified, Content-Type, and Content-Disposition.
- **ENG-005 (P0):** Use segmented transfer only after confirming correct `206 Partial Content`, byte range, total size, and a usable representation validator.
- **ENG-006 (P0):** Default to 4 parallel connections per eligible large file; allow 1, 2, 4, 6, or 8 in settings. Hard cap: 8 per file and 12 active HTTP workers globally in v1.
- **ENG-007 (P0):** Only segment files at least 32 MiB by default. Smaller files use one connection to avoid unnecessary overhead. Make the threshold configurable in advanced settings, with a safe minimum.
- **ENG-008 (P0):** Use streaming buffers (64–256 KiB per read/write batch) and bounded channels. Never buffer a full file or an entire segment in RAM.
- **ENG-009 (P0):** Write byte ranges to a single `.part` file with offset-based writes. On Windows, use a tested offset-based file-write implementation; serialize writes through a bounded writer task if needed to avoid shared-file pointer races.
- **ENG-010 (P0):** Validate each response's status, `Content-Range`, expected segment start/end/total, content length where supplied, and actual bytes written.
- **ENG-011 (P0):** Send `Accept-Encoding: identity` for byte-range operations and ensure automatic decompression cannot shift range offsets.
- **ENG-012 (P0):** Prefer strong ETag validation and use `If-Range` or equivalent conditional requests on every resumed range. Do not use weak ETags as `If-Range` validators.
- **ENG-013 (P0):** If a server returns `200 OK` to a range request, a mismatched `Content-Range`, a changed validator, or inconsistent total length, stop the segmented job. Never append that response to the partial file. Restart safely or fall back.
- **ENG-014 (P0):** Persist job metadata, segment offsets, validators, destination, and state in SQLite. Do not persist cookie values or authorization secrets.
- **ENG-015 (P0):** Checkpoint segment progress only after successful file writes; flush/sync data before committing durable offsets to SQLite. Recovery may re-download bytes that were not checkpointed, but must never skip bytes that were not durably written.
- **ENG-016 (P0):** Store incomplete output as a clearly named temporary `.part` file and rename atomically to the final file only after all byte ranges are validated and complete.
- **ENG-017 (P0):** Implement pause, resume, cancel, retry, and recovery after host restart.
- **ENG-018 (P0):** Handle offline state, DNS failures, connection resets, timeouts, disk-full, permission-denied, antivirus/file-lock, server errors, 401/403, 404, 416, 429, and 5xx distinctly.
- **ENG-019 (P0):** Use bounded exponential retry with jitter and a maximum retry count. Respect `Retry-After` for 429/503. Do not create aggressive retry loops.
- **ENG-020 (P0):** If a strong validator is unavailable, clearly mark cross-session resume as unsafe/unavailable; never claim full resume support for that job.
- **ENG-021 (P1):** Adaptive concurrency may reduce worker count when 429/503 or repeated resets occur, and may increase cautiously after stable throughput. Do not exceed the hard caps.
- **ENG-022 (P1):** Add a global and per-download speed limiter.
- **ENG-023 (P1):** Verify final file size; compute a local SHA-256 after completion for diagnostics. Only compare against a server-provided digest when it is trustworthy and correctly parsed. A locally calculated hash alone does not prove the server sent the intended file.

### 7.3 Authentication and cookies

- **AUTH-001 (P0):** Do not request or read cookies at initial installation.
- **AUTH-002 (P0):** Provide an explicit **Allow this site session for this download** flow that requests the optional `cookies` permission and optional host permission for the exact origin.
- **AUTH-003 (P0):** Only read cookies for the requested origin and only after the user explicitly consents. Do not capture arbitrary `Authorization`, custom auth headers, form bodies, local storage, or page contents.
- **AUTH-004 (P0):** Keep cookie values in memory only; never save them to SQLite, settings, logs, crash reports, or the downloads dashboard.
- **AUTH-005 (P0):** Do not forward cookies across an origin change or redirect. If the destination needs its own cookie grant, ask separately or fall back to Chrome.
- **AUTH-006 (P0):** If the request needs unsupported authentication, partitioned/cross-site session context, client certificates, integrated Windows authentication, or browser-specific request state, fall back to Chrome.
- **AUTH-007 (P1):** Re-fetch allowed site cookies from the browser after restart when resuming an authenticated job; if the session expired, pause and explain that the user must sign in again.

### 7.4 Queue and download management

- **UI-001 (P0):** Provide a full dashboard with Active, Queued, Paused, Completed, and Failed views.
- **UI-002 (P0):** Each row shows filename, progress, downloaded/total size, current speed, ETA, state, and source domain.
- **UI-003 (P0):** Provide pause/resume/cancel/retry actions.
- **UI-004 (P0):** Provide open file and show in folder actions for completed jobs.
- **UI-005 (P0):** Separate **Remove from list** from **Delete file**. Deleting a file requires explicit confirmation.
- **UI-006 (P0):** Prevent overwrite by default. Offer collision behavior: rename automatically, ask, or replace only after explicit confirmation.
- **UI-007 (P0):** Show details: source domain, sanitized URL, destination path, size, elapsed time, average/current speed, connection count, retries, server range support, validator type, and last failure reason.
- **UI-008 (P0):** Provide a paste-URL workflow with filename preview and destination.
- **UI-009 (P0):** Settings page for auto capture, exclusions, download folder, per-file connections, max concurrent downloads, speed limit, minimum file size, notifications, and language.
- **UI-010 (P1):** Queue ordering and drag/drop priority.
- **UI-011 (P1):** Per-domain capture rules and per-domain cookie-sharing status.
- **UI-012 (P1):** Search, filter, and sort completed/failed download history.

### 7.5 Localization and accessibility

- **LOC-001 (P0):** Support Arabic and English.
- **LOC-002 (P0):** Correct RTL/LTR layout, number formatting, filenames, and mixed-direction URLs.
- **LOC-003 (P0):** Do not reverse technical strings, paths, URLs, or progress values in RTL mode.
- **LOC-004 (P1):** Keyboard navigation, visible focus states, and accessible labels.

## 8. Handoff State Machine and Failure Safety

Automatic takeover must be transactional and idempotent.

1. **Detected:** A Chrome download event arrives.
2. **Eligibility check:** Confirm auto capture is enabled, the engine is connected, the item is not incognito or dangerous/policy-controlled, the scheme is HTTP/HTTPS, and a unique observed GET request can be matched.
3. **Pause requested:** Call `chrome.downloads.pause(downloadId)` immediately. If it fails or the browser item is no longer active, stop handoff.
4. **Paused:** Query the latest item state. If complete, interrupted, or no longer paused, do not cancel it.
5. **Engine prepare:** Send only the required metadata to the native host. The engine validates the URL, probes the resource, confirms `206`/`Content-Range` and a stable validator, reserves a safe destination, and durably inserts a job in a `prepared` state.
6. **Engine accepted:** The engine returns a stable internal job ID and confirms it can safely handle the resource. The extension persists the pending handoff record before touching the original again.
7. **Browser cancel:** Cancel the original Chrome item only after acceptance. If cancel fails or the browser item completed in the meantime, discard the prepared job and avoid duplicates.
8. **Engine commit:** Commit/start the prepared job. Commit must be idempotent. If the host disconnects between browser cancellation and commit, the next connection must reconcile the saved handoff record and commit the already-prepared job rather than lose it.
9. **Managed:** The engine performs the durable download. Extension UI subscribes to state/progress events.
10. **Rollback:** If any step before browser cancellation fails, discard the prepared job and resume the original Chrome item. If the browser item was already cancelled, recover by committing the persisted job; never silently discard both copies.

Requirements:

- Repeated events for the same Chrome download ID must not create duplicate engine jobs.
- A lost Native Messaging port must not corrupt or delete a job.
- Reconnection must query the engine's authoritative SQLite state and reconcile it with extension state.
- The service worker must not rely on in-memory state surviving suspension.
- Never cancel the original browser download before the native engine confirms durable acceptance.

## 9. Architecture

### 9.1 High-level components

**Browser extension (TypeScript, Manifest V3)**

- Background service worker: listens for download and webRequest events, manages handoff, Native Messaging connection, permission checks, and browser fallback.
- Popup: compact status, active jobs, total speed, engine connection, and dashboard shortcut.
- Dashboard/options pages: full queue, details, add URL, settings, and setup.
- Local extension storage: user preferences and non-secret UI state only.

**Native Messaging host + download engine (Rust)**

- Native host protocol process launched by Chrome/Edge.
- HTTP engine: metadata probe, redirects, range workers, retry policy, TLS validation, cookie-in-memory support, and speed accounting.
- File manager: safe filenames, `.part` files, offset writes, atomic finalize, and directory validation.
- SQLite repository: download records, segment state, validators, retries, and recovery metadata.
- Event publisher: sends bounded progress/state messages to the extension.

**Installer**

- Installs the native executable and host manifest.
- Registers user-scoped Native Messaging host keys for Chrome and Edge.
- Writes only the exact extension origins to `allowed_origins`; no wildcard origins.
- Supports clean uninstall and removes only its own registry keys/files.
- Does not require administrator rights when installed per user, where Windows policy permits.

### 9.2 Recommended stack

| Layer | Recommendation |
|---|---|
| Extension | TypeScript, Manifest V3 |
| UI | React + Vite (or a similarly small TypeScript UI stack) |
| Native engine | Rust stable |
| Async runtime | Tokio |
| HTTP | Reqwest with rustls; redirect and credential policy explicitly controlled |
| Local persistence | SQLite |
| Serialization | Serde JSON |
| Logging | `tracing`, with URL/query/header redaction by default |
| Installer | Inno Setup or WiX; select one and document the build/release path |
| Tests | Rust unit/integration tests + extension tests + Chrome/Edge manual/e2e matrix |

Avoid unnecessary frameworks, cloud dependencies, telemetry SDKs, and large UI component packages.

### 9.3 Native Messaging protocol

- Use `runtime.connectNative()` for one long-lived channel while the extension engine is connected.
- Use a versioned JSON envelope: `protocol_version`, `request_id`, `type`, `payload`.
- Use 32-bit length-prefixed UTF-8 JSON messages according to the Native Messaging protocol.
- Keep host-to-browser messages below 1 MiB; use a conservative internal target below 256 KiB. Never transmit file bytes through the channel.
- Validate all incoming schemas, message sizes, command names, and caller origin.
- `stdout` is protocol-only. Logs must go to `stderr` or a protected local log file.
- Use explicit message types, including: `hello`, `engine_status`, `download.prepare`, `download.commit`, `download.pause`, `download.resume`, `download.cancel`, `download.retry`, `download.list`, `download.remove`, `settings.get`, `settings.update`, `event.progress`, `event.state`, and `error`.
- Events must be rate-limited (target no more than 4 progress updates/second/job) and contain no secrets.
- On port disconnect, mark the UI as disconnected; do not delete jobs. Reconnect on the next startup/event with bounded backoff.

### 9.4 Persistence model (minimum)

**downloads**

- `id` (UUID)
- `source_url_dpapi_ciphertext` (encrypt the full URL at rest with Windows DPAPI scoped to the current user; required for recovery of signed URLs; never expose query strings in logs/UI by default)
- `final_url_dpapi_ciphertext` (only when needed for redirect recovery; encrypt identically and expire/clear when the job is removed)
- `final_origin`
- `filename`
- `destination_path`
- `temp_path`
- `expected_size`
- `mime_type`
- `etag`
- `last_modified`
- `validator_kind`
- `range_supported`
- `connection_limit`
- `state`
- `bytes_committed`
- `created_at`, `updated_at`, `completed_at`
- `retry_count`
- `last_error_code` (structured, not raw request/response secrets)

**download_segments**

- `id`
- `download_id`
- `segment_index`
- `start_byte`
- `end_byte`
- `committed_bytes`
- `state`
- `retry_count`

Cookies, authorization tokens, and raw request headers must not be stored in these tables.

## 10. Security, Privacy, and Data Handling

1. No cloud service or telemetry in v1.
2. No upload of files, hashes, filenames, URLs, or browsing activity.
3. Permission minimization:
   - Required only for core functions: `downloads`, `storage`, `nativeMessaging`, and `contextMenus` as needed.
   - `webRequest` and broad host access are optional and requested only when the user enables automatic capture.
   - `cookies` and host access are optional and requested only when the user explicitly enables session sharing for a specific site.
4. Read only the minimum request metadata needed to correlate a download. Do not persist browsing history.
5. Never log full URLs with query strings, Cookie, Authorization, Set-Cookie, or arbitrary request headers.
6. Do not forward credentials across origins or redirects.
7. Validate URL schemes, DNS results, redirects, IP ranges, content ranges, filenames, paths, and message payloads.
8. Prevent path traversal, reserved Windows filenames, control characters, invalid trailing dots/spaces, and overwrite attacks.
9. Store temporary files only under the configured download directory or a dedicated subdirectory controlled by the app. Never accept arbitrary filesystem paths from a webpage or untrusted content script.
10. Use HTTPS certificate validation. Never provide an option to disable TLS verification.
11. Never auto-accept Chrome danger prompts or suppress browser safety UI.
12. Installer must be signed before public distribution; development builds must be clearly marked.
13. Keep crash logs local, bounded, and scrubbed. Provide a **Clear local history and diagnostics** option.

### 10.1 SSRF and local network protection

The native engine must treat every URL as untrusted input, even if the extension observed it from a user-initiated browser download. Automatic mode must block loopback, private, link-local, multicast, reserved, unspecified, and metadata-service destinations. It must validate every redirect and protect against DNS rebinding by validating the address used for the actual connection, not only the initial DNS lookup. Do not let a webpage use the extension/native host to probe local router/admin panels or cloud metadata endpoints.

### 10.2 Cookie-sharing consent

- Explain plainly that granting the permission lets the extension read cookies for the selected site so the native engine can download a file that needs the user's login session.
- Consent is per origin and can be revoked from settings.
- Cookie values are transient, memory-only, and omitted from logs and diagnostics.
- If the request redirects to another origin, do not reuse source cookies there.

## 11. UX Requirements

### 11.1 Setup flow

1. User installs the extension.
2. Setup screen explains that the native engine is required for accelerated downloads.
3. User installs the companion runtime.
4. Extension checks Native Messaging connectivity and displays Engine: Connected / Not installed / Disconnected / Version mismatch.
5. User chooses the download directory (default: Windows Downloads folder).
6. User may enable automatic capture. The extension explains the optional broad site-access permission before requesting it.
7. Optional cookie-sharing is introduced only when a specific protected download needs it.

### 11.2 Popup

- Engine connection status.
- Current active download count.
- Aggregate current speed.
- Top 3 active tasks and their progress.
- Quick add URL action.
- Open full dashboard action.
- Clear indication when auto-capture is disabled or requires permission.

### 11.3 Dashboard

- Clean, compact, utility-focused interface; no decorative analytics or fake performance claims.
- Active queue is the default view.
- Per-file progress bars and numeric byte counts.
- State labels: Preparing, Downloading, Paused, Waiting for network, Retrying, Finalizing, Completed, Failed, Browser fallback.
- Speed and ETA should be omitted or marked unknown when unavailable; never fabricate an ETA.
- A download that uses one connection must say why (small file, no range support, no validator, user setting, or server throttle).
- Details panel includes a timeline of handoff, probe, retries, resume, and completion events.

### 11.4 Visual direction

Use a polished dark-first utility interface with strong contrast, clear typography, disciplined spacing, and restrained accent colors. Prioritize dense but readable information. Provide light theme as P1. Do not imitate IDM's dated UI. Do not turn the interface into a generic SaaS admin dashboard.

## 12. Performance and Resource Budgets

- Stream data; do not buffer full files or complete segments.
- Keep memory bounded with backpressure. Initial target: under 128 MiB native-engine working set with 3 active jobs and 12 workers under normal conditions (excluding OS file cache).
- Default 4 workers per large file; max 8 workers per file; max 12 global workers.
- Default max 3 active files; queued jobs do not open network connections.
- Use a minimum target segment size of 8 MiB; choose worker count as the minimum of the user setting, hard caps, and the number of 8 MiB segments that fit in the file. Never create tiny segments merely to satisfy a selected worker count.
- Idle engine CPU should be near zero; no polling loop when no jobs exist.
- UI progress refresh target: 4 updates/second/job or less.
- Disk-full and write-failure handling must preserve valid committed segments and never mark a file complete prematurely.

## 13. Observability and Diagnostics

Provide local diagnostic events with structured reason codes, for example:

- `CAPTURE_NO_PERMISSION`
- `CAPTURE_METHOD_UNKNOWN`
- `CAPTURE_AMBIGUOUS_REQUEST_MATCH`
- `CAPTURE_INCOGNITO_SKIPPED`
- `CAPTURE_DANGER_SKIPPED`
- `ENGINE_NOT_CONNECTED`
- `RANGE_UNSUPPORTED`
- `RANGE_RESPONSE_INVALID`
- `VALIDATOR_MISSING`
- `RESOURCE_CHANGED`
- `AUTH_REQUIRED`
- `AUTH_NOT_GRANTED`
- `REDIRECT_CROSS_ORIGIN`
- `SSRF_BLOCKED`
- `SERVER_RATE_LIMITED`
- `NETWORK_OFFLINE`
- `DISK_FULL`
- `FILE_ACCESS_DENIED`
- `HANDOFF_ROLLBACK`

Do not put credentials, full URLs, query strings, or response bodies in diagnostic entries. Diagnostics must make fallback understandable to a nontechnical user.

## 14. Testing Strategy

### 14.1 Local deterministic HTTP fixture

Build a local test server with endpoints for:

- Correct range support with strong ETag.
- Correct range support with Last-Modified only.
- Range ignored with `200 OK`.
- Incorrect/malformed `Content-Range`.
- Changed ETag/size between initial transfer and resume.
- HEAD unsupported but GET range supported.
- Redirect same origin and redirect cross-origin.
- Cookie-protected GET.
- 401, 403, 404, 416, 429 with Retry-After, 500, and 503.
- Connection reset after a configurable byte count.
- Slow response and per-connection throttling to test parallelism.
- Missing Content-Length/chunked response.
- Unicode and malicious Content-Disposition filenames.
- Empty file and large file.

### 14.2 Required automated tests

- Range partition arithmetic: no gaps, no overlaps, no overflow, exact total size.
- Content-Range parser and validator matching.
- Weak ETag rejection for If-Range.
- Resume offset arithmetic and committed-byte recovery.
- Retry backoff and Retry-After handling.
- Redirect credential stripping.
- URL/IP/SSRF validation, including redirects and DNS rebinding cases.
- Filename sanitization and path traversal defense.
- SQLite crash recovery and partial-write recovery.
- Native Messaging frame parser, size limits, malformed JSON, and unsupported protocol version.
- Handoff duplicate-event/idempotency and rollback tests.

### 14.3 Browser integration matrix

Test in current stable Chrome and Edge on Windows 10/11:

- Native host installed and not installed.
- Permission granted/denied/revoked.
- Auto capture enabled/disabled.
- Unique GET match, ambiguous match, no match, POST, and `blob:` download.
- Pause failure, cancel failure, engine disconnect, and browser restart.
- Existing download extensions installed (conflict test).
- Safe and dangerous download classifications.
- Incognito download.
- Cookie sharing granted/denied/revoked.
- Multiple simultaneous downloads and large files.

### 14.4 Performance verification

Use the deterministic throttled test server to compare one connection vs 2/4/8 connections under identical conditions. Record throughput, CPU, RAM, disk writes, and number of requests. The product must show the measured outcome and must not claim a fixed speed multiplier. On the public internet, compare only controlled repeated tests against the same file/source and state that results depend on the server and network.

## 15. Acceptance Criteria for v1

The release is not accepted until all P0 criteria pass.

1. A supported HTTP GET from the test server is detected and handed off without losing the original download if any handoff step fails.
2. A server-confirmed range-capable file uses the configured number of workers (bounded by file size and global limits), and the final SHA-256 matches the fixture's expected SHA-256.
3. A non-range server is not segmented. Automatic mode returns it to Chrome without producing a truncated or corrupted file.
4. A simulated network interruption leaves the job recoverable. After reconnection, the engine resumes only from durably committed offsets and the final file matches the expected hash.
5. If ETag/validator changes, the engine never combines bytes from the old and new resource versions.
6. If the engine is not installed or disconnected, Chrome downloads continue normally.
7. Unknown or ambiguous request method matching never leads to automatic takeover.
8. POST, `blob:`, `data:`, incognito, and dangerous/policy-controlled downloads remain browser-managed.
9. Cookies are never read before explicit site-scoped consent, never persisted, and never logged.
10. Cross-origin redirects never receive cookies from the original origin.
11. A malicious filename cannot escape the configured directory or overwrite an unrelated file without explicit user confirmation.
12. Browser or native-host restart does not corrupt the database or partial files; recoverable jobs appear in the dashboard after reconnection.
13. Native Messaging messages obey framing/size limits and stdout contains protocol data only.
14. Arabic/English and RTL/LTR layouts are usable and filenames/URLs render correctly.
15. There are no silent data-loss paths: every failed handoff either resumes the original browser download or shows a precise recoverable state.

## 16. Delivery Plan and Engineering Gates

Do not build the full dashboard first. Prove the risky integration and transfer paths before spending time on visual polish.

### Gate 0 — Feasibility spike (must pass)

- Build a minimal MV3 extension and Native Messaging host.
- Verify Chrome and Edge can connect to the same native host with their correct extension origins registered.
- Observe a browser download, pause it, and confirm the original can be resumed.
- Correlate a real GET request with the corresponding download event using URL/referrer/time; confirm POST and ambiguous cases are skipped.
- Download a fixture file using four range workers and verify exact Content-Range and hash.
- Simulate a network interruption and confirm safe resume from disk.

**Gate 0 exit:** a written test report, sample logs with secrets redacted, and a go/no-go decision. If the auto-capture correlation is unreliable on either browser, ship manual/context-menu download first and keep auto-capture behind an experimental flag until proven.

### Milestone 1 — Native engine foundation

- Rust project structure, Native Messaging framing, versioned commands, logging redaction.
- SQLite schema and crash recovery.
- HTTP probe, single-stream downloader, file naming, safe path handling.
- Pause/cancel/retry and durable partial state.

### Milestone 2 — Multi-connection engine

- Range capability probe and validator policy.
- Segment scheduler and bounded concurrent workers.
- Offset writer, durable checkpoints, finalization.
- Retry, offline, rate-limit, and resource-changed handling.
- Integration tests and hash verification.

### Milestone 3 — Browser integration

- MV3 service worker and Native Messaging bridge.
- Manual URL and context-menu flows.
- Automatic capture with strict method correlation and rollback.
- Optional site-scoped cookie consent.
- Chrome/Edge compatibility and failure-path tests.

### Milestone 4 — UX and settings

- Popup and full dashboard.
- Queue controls, details panel, progress/ETA, history.
- Download folder, concurrency, speed limit, exclusions, notifications, localization.

### Milestone 5 — Installer, hardening, release

- Per-user installer and uninstaller.
- Chrome and Edge native-host registry registration.
- Stable extension IDs in allowed origins; no wildcard origin.
- Version compatibility checks and native-host update path.
- Security review, regression suite, signed release build, user-facing privacy/permission explanation.

## 17. Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Auto-capture cannot reliably correlate a download to its HTTP method | Wrong or broken handoff | Unique URL/referrer/time match only; unknown/ambiguous means browser fallback; Gate 0 validation |
| Server ignores Range or throttles parallel connections | No acceleration or failed segments | Preflight, per-response validation, adaptive reduction, single-stream/manual fallback |
| Resource changes during resume | Corrupt mixed-version file | Strong validator and `If-Range`; restart if representation cannot be validated |
| Session cookies are unavailable to native engine | 401/403 | Site-scoped opt-in cookie bridge; fallback when insufficient |
| Native host crashes/disconnects | Active transfer interruption | SQLite checkpoints, idempotent recovery, reconnect and resume |
| Browser Safe Browsing decision bypassed | User safety risk | Never auto-take over dangerous/policy-controlled items; explain browser-only handling |
| Native URL fetch used for SSRF | Local network exposure | DNS/IP validation, redirect validation, no private IP in automatic mode |
| Browser proxy/PAC differs from native network path | Download fails or uses unexpected route | Clearly disclose that native requests do not automatically inherit browser-specific proxy/PAC configuration; do not claim parity; keep browser fallback available |
| Extension permission prompts reduce adoption | Setup friction | Required permissions minimal; optional webRequest/host/cookies only when the feature is enabled |
| Browser downloads extension conflicts | Duplicate capture or filename behavior | Idempotency, event conflict tests, user exclusions, conservative fallback |

## 18. Release Definition

### v1.0 must include

- Chrome + Edge, Windows 10/11 x64.
- Companion native engine installer.
- MV3 extension, Native Messaging integration, dashboard.
- Manual direct-URL and context-menu downloads.
- Multi-connection HTTP range downloads with strict validation.
- Durable pause/resume/retry and recovery after browser/native-host restart.
- Conservative optional automatic capture for uniquely matched GET downloads.
- Site-scoped optional cookie sharing.
- Safe browser fallback for unsupported downloads.
- Arabic/English UI.
- No cloud backend or telemetry.

### Explicitly deferred

- macOS/Linux.
- Background downloads that continue after the browser is fully closed. In v1, the host may stop when the browser closes; the job is persisted and should resume when the browser/extension reconnects. A separate always-running Windows tray service can be evaluated later if uninterrupted closed-browser downloads become a product requirement.
- POST/form download replay.
- Full custom-header/session capture.
- HLS/DASH and video-stream capture.
- Browser proxy/PAC and client-certificate parity. The native engine must not imply that it inherits Chrome/Edge-only proxy configuration.
- Cloud sync and remote control.

## 19. Instructions for the Implementation Agent

1. Start by inspecting the existing repository and report its current structure, languages, build system, and test setup. Do not replace working project structure without evidence.
2. Before implementation, produce a short technical plan for Gate 0 with concrete files, APIs, test endpoints, and measurable pass/fail conditions.
3. Do not begin the full dashboard before Gate 0 passes.
4. Implement in milestones. Each milestone must compile, have tests, and include a concise verification report.
5. No fake download progress, simulated speed, placeholder backend, or UI-only controls. Every visible action must be connected to a working engine operation.
6. Never silently fall back while displaying the job as managed. Clearly distinguish browser-managed and engine-managed downloads.
7. Never weaken TLS validation, range validation, validator checks, SSRF protections, path safety, or credential isolation to make a test pass.
8. Do not capture arbitrary request headers or request bodies. Do not store cookies, signed URLs, or secrets in logs.
9. Keep abstractions proportional to the requirements. Prefer a small, testable design over premature generalization.
10. Do not claim a speed multiplier. Benchmark against a controlled fixture and report measured results.
11. Update this PRD only when a technical discovery requires a change; explain the evidence and its impact before deviating from a P0 requirement.
12. When a requirement cannot be implemented safely with current browser APIs, document the limitation and implement the specified fallback rather than inventing an unsupported workaround.

---

## 20. Primary Technical References

These sources define the browser and HTTP constraints that informed this PRD. Re-check them during implementation because browser APIs and minimum versions can change.

1. Chrome Downloads API: https://developer.chrome.com/docs/extensions/reference/api/downloads
2. Chrome `webRequest` API and Manifest V3 blocking limitation: https://developer.chrome.com/docs/extensions/reference/api/webRequest
3. Chrome Native Messaging: https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
4. Chrome extension service worker lifecycle: https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle
5. Chrome optional permissions: https://developer.chrome.com/docs/extensions/reference/api/permissions
6. Chrome cookie API and partitioned-cookie behavior: https://developer.chrome.com/docs/extensions/reference/api/cookies
7. Chrome permissions and host permissions: https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions
8. Microsoft Edge Native Messaging: https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging
9. RFC 9110 — HTTP Semantics (Range, If-Range, Content-Range, 206 Partial Content): https://www.rfc-editor.org/rfc/rfc9110.html
10. Rust Windows `FileExt` offset-based read/write documentation: https://doc.rust-lang.org/std/os/windows/fs/trait.FileExt.html

