# Browser Download Manager

A browser-integrated download manager for Windows 10/11 with Chrome/Edge/Brave 120+.
An MV3 extension observes downloads; a Rust native host does the transfer with
validated HTTP byte ranges, durable resume and bounded concurrency.

This repository implements **Gate 0 + milestones 1–2** of the PRD
(`browser-download-manager-prd.md`), plus the browser integration and a
functional dashboard. Gate 0 was verified in a real Chrome 158 on Windows 10:
[`docs/gate0-report.md`](docs/gate0-report.md) lists the checks, the evidence
and the defects that were found and fixed;
[`docs/limitations.md`](docs/limitations.md) lists the documented gaps.

## Layout

```
fixtures/server.js        deterministic HTTP fixture server (PRD 14.1)
native/                   Rust workspace
  crates/protocol/        Native Messaging framing + envelopes + reason codes
  crates/engine/          probe, ranges, transfer, SQLite state, safety checks
  crates/host/            the Native Messaging host process (bdm-host.exe)
extension/                MV3 extension (TypeScript, no UI framework)
  src/background/         service worker, handoff, native bridge
  src/shared/             protocol, settings, eligibility, handoff machine, i18n
  src/ui/                 popup + dashboard
  src/ui/fonts/           bundled Tajawal (SIL OFL), so the UI renders offline
  src/ui/icons/           generated extension logo (16/32/48/128 PNG)
  src/test/               node:test suites for the pure modules
scripts/register-host.mjs registers the host for Chrome, Edge, Brave and Chromium (per user)
scripts/smoke-host.mjs    drives bdm-host.exe over the Native Messaging protocol
scripts/make-icons.mjs    draws the icon set from the same gradient as the UI
scripts/browser/          real-browser acceptance tests (CDP, isolated profiles)
docs/                     plan, report, limitations, evidence/
```

## Build and test

Engine (needs Rust; no C toolchain is required, see `docs/limitations.md`):

```bash
cd native
cargo test --workspace  # unit + end-to-end tests (needs node for the fixture)
cargo build --release -p bdm-host
cd .. && node scripts/smoke-host.mjs   # speaks the real protocol to the host
```

`Cargo.lock` pins a few dependencies to releases that link without `dlltool`
on this toolchain; see [`docs/limitations.md`](docs/limitations.md) before
running `cargo update`.

Extension:

```bash
cd extension
npm install
npm run check         # tsc --noEmit
npm test              # compiles and runs node:test suites
npm run build         # emits dist/ (loadable unpacked extension)
node scripts/make-icons.mjs  # regenerates src/ui/icons (only when the mark changes)
```

Real-browser acceptance tests (Chrome 120+ installed; they launch their own
headless Chrome with a temporary profile and never touch your downloads):

```bash
node scripts/browser/t1-install.mjs      # install + Native Messaging
# every suite honours BDM_CHROME_PATH, e.g. to run against Brave:
# BDM_CHROME_PATH="$LOCALAPPDATA/BraveSoftware/Brave-Browser/Application/brave.exe" node scripts/browser/t1-install.mjs
node scripts/browser/t2-auto-handoff.mjs # automatic capture, real 100 MB, integrity
node scripts/browser/t3-local-matrix.mjs # ranges, redirects, names, refusals
node scripts/browser/t4-recovery.mjs     # host kill, browser restart, worker stop
node scripts/browser/t5-ui.mjs           # dashboard, RTL, popup, screenshots
```

Each writes `docs/evidence/gate0-t*.json` and exits non-zero on a failed check.
`t2` downloads CacheFly's public 100 MB test file (a direct 206 with a usable
validator and no rate limiting) and also runs `curl` for the baseline size and
hash; the rest use the local fixture only.

Fixture server:

```bash
node fixtures/server.js --port 8788
# {"port":8788,"redirectPort":…,"base":"http://127.0.0.1:8788",…}
```

## Run it

1. `cd native && cargo build --release -p bdm-host`
2. Load `extension/dist` as an unpacked extension; copy its id.
3. `node scripts/register-host.mjs --extension-id <id>` (writes only `HKCU`, for
   every Chromium browser; each reads its own registry key).
   To register just Brave, add `--browser brave`. Note that Brave resolves the
   host through the *Chromium* registry key first (then Chrome's), and never
   reads its own BraveSoftware key, so `--browser brave` also writes the
   Chromium and Chrome keys; all of them point at the same shared manifest.
   Re-run this step whenever the project folder moves or the extension is
   loaded from a different path, because both change the registered path/ID.
4. Open the dashboard: the engine should show **Connected**.
5. Paste a direct URL, or right-click a link → **Download with Manager**.

Chrome asks for the site access once at install, and eligible downloads are
taken over from then on: a download started in the browser needs no copied
link. Turn automatic capture off in the dashboard if you prefer. Servers that
do not support ranges, or send no strong validator, are still taken over and
downloaded through the engine as one plain stream (restarting from zero if
interrupted) whenever the size is known. Downloads that are not eligible
(unknown size, incognito, unclear request method, policy or danger state)
stay in the browser and show a reason in the dashboard.

## Interface

The dashboard and the popup share one dark-first design (light follows the
system) in Arabic and English. The layout uses logical properties, so Arabic
mirrors with the same markup, while numbers, sizes, speeds, paths and URLs keep
LTR order inside the RTL page. Tajawal is bundled in `src/ui/fonts/` (SIL OFL),
so the typeface never depends on the network.

The header carries the extension's own logo, generated by
`scripts/make-icons.mjs` so the toolbar, the extension list, the notifications
and the tab all use the same mark. Each download row shows only what the current
state needs: name, state, percentage, size, speed, time left, and exactly the
actions that apply (pause, resume, cancel, retry, open, show, remove). Settings
live in a side drawer, a download's facts in a sheet, and the downloads the
browser kept — the ones the manager did not take over — behind a small counter
beside the tabs, each with the reason it stayed in the browser. "Open" and
"Show in folder" act on that job's own file through the native host, because
Chrome has no download item for an engine-managed transfer.

The dashboard is a small 3D surface rather than a flat list: the metric cards
tilt under a mouse pointer, a glow follows the cursor, the logo floats above an
animated aurora, and the progress bar carries a moving sheen while a job runs.
A sparkline under the live speed shows the last dozen seconds, each transfer row
names how many sockets it holds (`16×`), and the settings drawer has a single
**Turbo** button for the fastest configuration. Everything is restrained to
`prefers-reduced-motion: no-preference` and a fine pointer, so touch screens and
reduced-motion users get the flat, static version.

## Design rules this code keeps

- The browser item is cancelled only after the engine durably accepted the job;
  every earlier failure resumes the browser download.
- A byte range is written only after its `206`, `Content-Range`, total length
  and validator were checked; a `200 OK` to a range request is never appended.
- Offsets are committed to SQLite only after the bytes were written and
  synced, so a crash can repeat bytes but never skip them.
- Cookies are read only after a per-origin consent, kept in memory, never
  stored, never logged, and never sent across an origin change.
- The native host treats every URL as untrusted: loopback, private,
  link-local, multicast, reserved and metadata addresses are refused in
  automatic mode.
- No telemetry, no cloud service, no uploads, no account.

## Getting the most out of the line

One TCP connection rarely fills a fast line: the window ramps up slowly and
many servers throttle each connection. When the server offers ranges and a
strong validator, the engine cuts the file into 2 MiB segments (from 8 MiB) and
spreads them over up to 16 sockets per file. The workers share one queue: a
socket that finishes early pulls the next segment instead of waiting for a
neighbour with a fixed slice, so a slow connection cannot hold back the tail.
Safely resumable files below the configured threshold still stay in the manager,
using one resumable connection instead of parallel segments.
Across every job a shared 64-permit budget keeps the total number of range
requests bounded, and the dashboard's **Turbo** button sets 16 connections, an
8 MiB segmentation threshold and no speed limit in one click (the default is
8 connections).

These are ceilings, not promises. The line, the server and its rate limiter
decide the result: a server that answers `429` is obeyed (`Retry-After` plus
exponential backoff, reported as `SERVER_RATE_LIMITED`), and past a certain
point more sockets only add overhead. When the port itself is the limit, 16
connections cannot create bandwidth that the line does not have.
