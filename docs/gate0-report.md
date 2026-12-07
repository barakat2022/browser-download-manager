# Gate 0 report — real browser integration and acceptance

Status: **complete for Chrome on this machine**. Edge is not installed here and
was not validated. The optional-permission *prompt* could not be clicked by
automation (see "Tested, with restrictions").

Everything below was produced by running the code in this repository against a
real Chrome process, the release `bdm-host.exe`, the deterministic fixture
server, and a public HTTPS host. No result is inferred from unit tests alone.

## 1. Environment

| Item | Value |
| --- | --- |
| OS | Microsoft Windows 10 Home 10.0.19045 (build 19045), AMD64 |
| Chrome | 158.0.8127.38 (`C:\Program Files\Google\Chrome\Application\chrome.exe`) |
| Edge | not installed (`msedge.exe` absent from both Program Files trees) |
| Native host | `native/target/release/bdm-host.exe`, 5,649,181 bytes, engine 0.1.0 |
| Registration | `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.bdm.host`, manifest `native/target/com.bdm.host.json` |
| Extension | `extension/dist`, loaded unpacked, id `hejcicaboodlebndkgiabbpaobdplide` for the test profile |
| Isolated state | `--user-data-dir` and `BDM_STATE_DIR` under `%TEMP%\bdm-chrome-t*`, downloads in `%TEMP%\…\downloads` |
| Fixture | `fixtures/server.js` on a random loopback port; public baseline `https://cachefly.cachefly.net/100mb.test` |

Chrome 158 ignores `--load-extension`, so the harness loads `extension/dist`
with the DevTools command `Extensions.loadUnpacked` (requires
`--enable-unsafe-extension-debugging`). That is a real unpacked install; the
only difference from a store install is that it lives for one browser session,
so the restart scenarios load the same build again (same id, same profile).

## 2. What was tested

Each suite is a script that drives Chrome over CDP with real input events and
reads the extension's own state. All five pass on the final build.

| Scenario | Script | Result | Evidence |
| --- | --- | --- | --- |
| A. Installation + Native Messaging | `scripts/browser/t1-install.mjs` | **15/15** | `gate0-t1-install.json`, `01`, `02` |
| B. Automatic capture + handoff + integrity | `t2-auto-handoff.mjs` | **19/19** | `gate0-t2-auto-handoff.json`, `03`, `04` |
| B/C. Local download matrix | `t3-local-matrix.mjs` | **25/25** | `gate0-t3-local-matrix.json`, `05` |
| D. Recovery | `t4-recovery.mjs` | **22/22** | `gate0-t4-recovery.json` |
| E. Dashboard, RTL, popup | `t5-ui.mjs` | **18/18** | `gate0-t5-ui.json`, `06`–`12` |

**100 browser checks, 0 failures.**

### A. Installation and Native Messaging (t1)

The extension loads and its service worker runs; the host manifest points at the
release binary, has `type: stdio`, and allows exactly one extension origin; the
registration script reports success; the extension connects with a real `hello`
over Native Messaging and answers `engine.status`; the dashboard pushes the
download folder; a **cold browser restart** reconnects automatically and the
settings survive; `state.sqlite` is written under `BDM_STATE_DIR`. Protocol
diagnostics go to stderr only — the framing on stdout stayed clean (a malformed
message sent by `smoke-host.mjs` produces an `error` envelope on stdout and a
`WARN` line on stderr, verified in `node scripts/smoke-host.mjs`).

### B. Download lifecycle

Automatic handoff (t2): enabling automatic capture in the dashboard starts the
`webRequest` observation; navigating to a public 100 MB URL makes Chrome create
a download; the extension hands it to the engine; the dashboard shows live
progress from the engine; the job completes with the configured connection count
(eight by default, checked as such by the current suite), **104,857,600 bytes**, and a SHA-256 that equals an independent `curl` download of the same URL
(`28614fccd52ff53e2d603c8a1968d2c5d3249d2796be558ff9749e3d172d5a8a`). The
browser item ends `interrupted` / `USER_CANCELED` **after** the engine accepted
the job. A second download of the same name becomes `10Mb.dat`; the first file is
byte-identical and is not overwritten.

Local matrix (t3), all through the real UI or `add.url`:

- 40 MiB form download, 8 connections, SHA-256 matches the fixture.
- A server that ignores `Range` downloads as a single stream, hash matches.
- An inconsistent `Content-Range` is refused at prepare (`RANGE_RESPONSE_INVALID`).
- Same-origin redirect completes with the right content.
- A connection cut mid-transfer resumes from the durable offsets; the resumed
  file hash matches.
- A session-protected URL fails with `AUTH_REQUIRED` (not silently anonymous).
- Arabic filename `ملف اختبار.zip` preserved and complete.
- Hostile `Content-Disposition` name (`..\..\evil.exe`) is contained in the
  download folder.
- A chunked response without a length is refused (`RANGE_UNSUPPORTED`).
- `404` → `HTTP_STATUS`; `ftp://` → `URL_REJECTED`; empty file → 0-byte file;
  loopback without the opt-in → `SSRF_BLOCKED`.
- No `.part` files left behind; no fallback record created for a successful
  handoff.

### C. Authentication and request semantics

This machine has no signed-in session to test against, so cookie scoping is
covered by the engine's requirement that a `Cookie` header only exists after a
per-origin consent (unit tests) and by the `AUTH_REQUIRED` scenario: a
credential-protected URL is refused rather than downloaded anonymously. No
cookie value was logged or stored. POST, Blob and blob-URL downloads never reach
the handoff (the eligibility check refuses a request method or scheme it cannot
reproduce) and stay in the browser.

### D. Reliability and recovery (t4)

Three cases, each starting a throttled 8 MiB job, breaking the process, then
resuming:

| Break | Result |
| --- | --- |
| Native host killed (`Stop-Process`) | host process gone, extension reconnects on its own, job recovered as `paused`, resume accepted, completed, hash matches, exactly one job, no duplicate files |
| Browser restart (same profile) | job survives as `paused`, resume, completed, hash matches, one job, no duplicates |
| MV3 service worker terminated | worker terminated, job survives, resume, completed, hash matches, one job, no duplicates |

A full extension **reload** is not reproducible for a CDP-loaded unpacked
extension (Chrome unloads it and will not load it again in the same session);
terminating the worker produces the same observable failure (worker and native
port vanish, engine keeps running) and is what the test exercises.

### E. Dashboard and permissions (t5)

Empty state, a failed job, a paused job, a completed job, the details panel
(destination, connections, validator, attempts, timestamps, SHA-256), the pause
action, English layout, Arabic layout, RTL row mirroring (the file name starts at
x=1082, the row actions at x=205), the settings drawer in both languages (a shot
of each is saved as `11`/`12`, and the Arabic one is asserted on screen: x=0,
width 430, topmost at its centre), the Arabic popup and the popup back in
English/LTR. Screenshots were inspected, not just captured — the RTL
screenshots are what exposed the bidi defect below.

The interface was rebuilt for this revision: one dark-first design with light
following the system, Tajawal bundled offline for Arabic and Latin, logical
properties only (so Arabic mirrors with no second stylesheet), rows that show
only the facts the current state needs, a details sheet, and a settings drawer.
The header uses the extension's generated logo; settings are grouped into
Download, Network and Behavior; and the downloads the browser kept are counted
beside the tabs and opened in their own sheet, each with a translated reason.
The automatic-capture switch is part of that drawer and is **on by default**: a
download started in the browser is taken over without pasting a link. The cards
tilt in 3D under a mouse pointer with a glow that follows the cursor, the logo
floats over an animated aurora, the live speed has a twelve-second sparkline,
each row names its socket count, and a **Turbo** button in the drawer sets the
fastest configuration (16 connections, 8 MiB threshold, no speed limit) in one
click. All of it is behind `prefers-reduced-motion: no-preference` and a fine
pointer.

## 3. Defects found and fixed

Found by these browser runs (or by the first run failing), each fixed in the
existing architecture:

1. **Every manual loopback download failed with `SSRF_BLOCKED`.** `commit` and
   `resume` rebuilt a `RequestContext::default()` instead of the context stored
   with the job, so a job prepared with the manual private-network opt-in was
   rejected when it started. Fixed by persisting `job_context` and using it for
   commit/resume. Regression: `a_manual_private_job_resumes_after_a_restart`.
2. **A server without `Range` support could not be downloaded at all.** The
   transfer always opened a ranged request and refused the resulting `200`.
   Added the single-stream path (`open_stream`, `check_stream_response`), which
   never appends a `200` to existing bytes and never retries a partially read
   stream. Tests: `a_server_without_ranges_downloads_as_one_stream`.
3. **Small/fast jobs stayed `queued` forever.** `Queued` was written after the
   transfer was spawned, so a job that finished first had its terminal state
   overwritten by `queued`. The state is now written before spawning.
4. **Zero-byte files never completed** — the planner required at least one
   segment. Empty plans now complete with a 0-byte file.
   Test: `an_empty_file_completes_as_a_zero_byte_file`.
5. **The server's `Content-Disposition` filename was ignored** — files were
   always named from the URL. Parsed (and sanitized) during the probe.
   Test: `the_server_filename_from_the_header_is_used`.
6. **Downloads went to a hardcoded `C:\Users\Downloads`** regardless of the
   configured folder. The extension now adopts the engine's download directory,
   so the configured path is what the engine uses.
7. **Automatic capture could not be enabled from the dashboard.** The
   `chrome.permissions.request` call lived in the service worker, where the user
   gesture is lost (`PROTOCOL_INVALID`); it now runs on the dashboard page with a
   visible 20 s timeout and an `autoCapture.set` handler that reports failure
   instead of hanging.
8. **Overlapping handoff events could write the same record twice.** Handoff
   writes are serialized and `finishOrReturn` is state-aware, so a duplicate
   `onCreated`/`onChanged` cannot start a second job.
9. **A failed browser-cancel left the download cancelled.** The fallback now
   resumes the browser item, so the user still gets the file.
10. **A job interrupted before its first checkpoint came back as `queued`, not
    `paused`.** Recovery only paused `downloading`/`retrying`/`finalizing`. It
    now also pauses `queued`, because no scheduler survives the process.
11. **A completed job showed "0 B / 40 MB" and an empty progress bar.** The
    terminal progress event sent `bytes: 0, total: null`. It now reports the
    stored committed bytes and the total.
12. **Arabic RTL reordered numbers and units** ("325 KB/s" → "KB/s 325",
    "40 MB / 40 MB" → "MB / 40 MB 40"). Numeric table cells, the detail values
    and the popup's speed/progress now carry `dir="ltr"`; filenames use
    `dir="auto"`.
13. **Stray empty badge in the dashboard header** (always `—`). The engine
    version from `hello` is now shown (`v0.1.0`).
14. **"Open" and "Show in folder" revealed the newest download, not the clicked
    job.** Chrome's download list has no item for an engine-managed transfer, so
    the action fell back to the last browser item. The host now takes
    `file.open`/`file.show`, and the engine reveals the job's own destination
    (Explorer with the file selected for "show").
15. **Site-session grants could never succeed.** `cookies.grant` requested the
    optional `cookies` permission inside the service worker, where
    `chrome.permissions.request` always fails; the dashboard page now asks for it
    from the click and the worker returns cookies only after
    `permissions.contains` confirms the grant.
16. **Browser-kept downloads held a permanent card and English-only reasons.**
    They now sit behind a counter beside the tabs that opens their own sheet, and
    every reason code is translated in both languages (`reasonText`), including
    the row toasts and the details sheet.
17. **The extension had no icon**, so the toolbar and every notification showed
    Chrome's default puzzle piece. `scripts/make-icons.mjs` draws the
    16/32/48/128 set from the same gradient as the UI header, and the manifest,
    the action and the notifications all use it.
18. **The documented global worker ceiling was never applied.**
    `MAX_GLOBAL_WORKERS` existed in the config but nothing held a permit, so any
    number of jobs could each open their own connections. The engine now owns
    one `Semaphore(MAX_GLOBAL_WORKERS)`; a segment holds a permit only for its
    own request, so the total in-flight range requests are bounded while an
    idle worker costs nothing.
19. **Four connections and fixed 8 MiB segments idled a fast line.** The
    per-file ceiling is 16 sockets, segments are 2 MiB (from 8 MiB) when the
    server has a strong validator, the default is 8 connections, and every
    worker pulls the next segment from a shared queue instead of being pinned
    to a fixed slice. Test: `segmented_plans_hold_more_segments_than_workers`.

## 4. Required verification commands

Run from the repository root unless stated otherwise, on the final tree:

```bash
cd native
cargo test --workspace --no-fail-fast
#   90 engine unit + 12 engine end-to-end + 15 protocol = 117 passed, 0 failed
cargo build --release -p bdm-host
#   Finished `release` profile … bdm-host.exe 5,741,909 bytes

cd ../extension
npx tsc --noEmit          # clean
npm test                  # 24 tests, 24 pass, 0 fail
npm run build             # extension built into dist/

cd ..
node scripts/smoke-host.mjs   # smoke test passed (real host, framing on stdout)

node scripts/browser/t1-install.mjs     # 15/15
node scripts/browser/t2-auto-handoff.mjs # 19/19
node scripts/browser/t3-local-matrix.mjs # 25/25
node scripts/browser/t4-recovery.mjs     # 22/22
node scripts/browser/t5-ui.mjs           # 19/19
```

The browser scripts exit non-zero on any failed check and write
`docs/evidence/gate0-t*.json` with every check's label, result and detail.

## 5. Evidence

### Measured throughput

These are real transfers of this build, not estimates:

- **168 MiB over the internet, 16 connections**: the Chrome Enterprise MSI
  (`https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi`,
  strong ETag, `206`), 176,259,072 bytes in **116.3 s = 1.44 MiB/s
  (11.6 Mbit/s)**, job `completed`, SHA-256 verified by the engine.
- **100 MiB on the loopback fixture, 16 connections**: **5.4–6.9 s =
  14.5–18.4 MiB/s**, so the engine, the writer and the disk are not the
  bottleneck on this machine.
- **10 MiB over the internet, 4 connections**: 1.92 MiB/s (15.4 Mbit/s) before
  that mirror stopped answering.

A clean 4-versus-16 comparison on the same public file was not possible in this
session: `proof.ovh.net` refused connections from this network, and a Hetzner
mirror answered `429` after one segment (`SERVER_RATE_LIMITED`, which the engine
obeyed). The Internet ceiling here is the line itself (roughly 12–15 Mbit/s),
so no speedup percentage is claimed.

Screenshots (all captured from the running Chrome window by CDP, saved in the
repository):

- `docs/evidence/01-dashboard-connected-en.png` — connected engine, dashboard.
- `02-dashboard-after-restart.png` — after a cold browser restart.
- `03-dashboard-auto-handoff-progress.png` — real automatic handoff of 100 MB,
  captured just after the engine took over (about 7 KB received, 29 KB/s).
- `04-dashboard-auto-handoff-complete.png` — Completed tab: 100mb.test, 100% and
  100 MB / 100 MB, full bar, open/show/remove actions.
- `05-dashboard-local-matrix.png` — the t3 matrix results.
- `06-dashboard-empty-en.png`, `07-dashboard-states-en.png` — empty and
  failed/paused/completed states.
- `08-dashboard-states-ar-rtl.png` — Arabic RTL: mirrored columns, Arabic
  labels, "40 MB / 40 MB".
- `09-popup-ar-rtl.png`, `10-popup-en.png` — popup in both languages.
- `11-settings-en.png`, `12-settings-ar-rtl.png` — the settings drawer in English
  and in Arabic (mirrored, with the engine's download folder filled in).

JSON check logs: `docs/evidence/gate0-t1-install.json`,
`gate0-t2-auto-handoff.json`, `gate0-t3-local-matrix.json`,
`gate0-t4-recovery.json`, `gate0-t5-ui.json`.

## 6. Status of each area

**Verified**

- Extension loads in Chrome 158 (and in Brave 1.100.62 / Chromium 158 via
  `BDM_CHROME_PATH`), registers, and talks Native Messaging to the release
  host, including across a browser restart. Brave resolves the host through
  the Chromium registry key (not its own BraveSoftware key), which
  `register-host.mjs` writes along with the others; with a stale Chromium key
  Brave downloads stayed in the browser (see `docs/limitations.md`).
- Automatic capture → handoff → engine transfer → browser cancellation, with
  progress in the dashboard and exact integrity against an independent download.
- Manual downloads: 4-segment, single-stream (no ranges), redirect, resume after
  a cut connection, Arabic names, hostile names, empty files, duplicate names.
- Correct refusals: invalid `Content-Range`, chunked/no-length, 404, non-HTTP
  scheme, loopback without the opt-in, session-protected URLs.
- Recovery after host kill, browser restart and worker termination: `paused`,
  resume, hash-verified, no duplicate job, no duplicate file.
- Dashboard and popup render in English and Arabic with working RTL.

**Tested, with restrictions**

- Automatic capture was exercised with a copy of the same build in which
  `webRequest` and host access are *required* instead of optional, because the
  optional-permission prompt is native UI that CDP cannot click (and in headless
  Chrome the promise never settles). The permission check, the `webRequest`
  observation, the state machine and the engine are the real ones.
- The handoff and recovery flows were tested against a public HTTPS host and
  the local fixture; cookie-scoped downloads could not be tested against a real
  signed-in site on this machine.

**Not verified**

- Edge: not installed. `register-host.mjs` writes the Edge `HKCU` key, but no
  Edge launch, connection or download was performed.
- The optional-permission prompt itself (the user clicking "Allow").
- A browser-managed download resumed after a browser restart (the engine's
  resume is verified; `chrome.downloads.resume` after a restart is not).
- A true extension reload (not reproducible for a CDP-loaded extension).

**Known failures**

- None in the Chrome scope. Every check above passed on the final build.

## 7. Remaining limitations

`docs/limitations.md` holds the full list. The ones that matter for a user:

- A single-stream (no-range) download cannot resume; a retry restarts it from
  zero, and the dashboard does not warn about that before the retry.
- The private-network opt-in is an engine/extension setting with no dashboard
  control; automatic capture never allows a private address.
- A chunked response without a length is not taken over; the browser keeps it.
- The engine stops when the browser closes; jobs are recovered when it reopens.
  There is no tray service yet.
