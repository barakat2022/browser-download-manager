# Limitations and deviations

Per PRD section 19.11/19.12: every deviation below is recorded with the
evidence that forced it, and every limitation names the specified fallback that
is implemented instead.

## 1. Build-environment deviations

**SQLite is the OS build (`winsqlite3.dll`), not `rusqlite` bundled.**

- Evidence: this machine has no C toolchain. `rusqlite` with `bundled` compiles
  SQLite from C and cannot build; the MSVC toolchain is present but the Windows
  SDK (UCRT headers and import libraries) is not installed, so `cl.exe` cannot
  compile it either.
- What is used instead: Windows 10/11 ship SQLite 3.43.2 as a system DLL, and
  the MinGW linker links a DLL directly. `native/crates/engine/src/sqlite.rs`
  declares the small API surface the repository needs (prepare, bind, step,
  column, exec) with result codes checked on every call.
- Impact: same engine, same SQL, same durability settings (`journal_mode=WAL`
  with a `DELETE`-journal fallback, `synchronous=FULL`, `foreign_keys=ON`). No
  behavior in the PRD depends on which SQLite build is linked.

**Dependency versions are pinned so the GNU target can link without `dlltool`.**

- Evidence: this machine has no binutils assembler. `windows-sys` 0.61
  generates the GNU import libraries for the Windows system DLLs by calling
  `dlltool`, which needs `as`; the build failed with
  `error calling dlltool 'dlltool.exe': program not found` and, with rustup's
  bundled `dlltool`, with `dlltool could not create import library`.
- What is used instead: `Cargo.lock` pins `tokio 1.40`, `mio 1.0.4`,
  `reqwest 0.12.9`, `hyper-util 0.1.10`, `native-tls 0.2.12`, `schannel 0.1.23`
  and `uuid 1.10`, which resolve `windows-sys` 0.52 and use the prebuilt
  `windows_x86_64_gnu` import libraries. `native/Cargo.toml` carries the two
  pins that cannot be expressed through `Cargo.lock` alone, with a comment.
- Impact: none on behavior. Running `cargo update` may select releases that
  need `dlltool` again; on a machine with binutils or the MSVC SDK the pins can
  be dropped.

**TLS uses Windows SChannel (`native-tls`), not `rustls`.**

- Evidence: `rustls` needs `ring`, which builds C code; there is no C compiler.
- What is used instead: SChannel, the OS TLS stack, through a pure FFI binding.
- Impact: certificate validation stays mandatory and cannot be disabled. The
  redirect/credential policy is enforced by the engine, not by the TLS stack.
  `Accept-Encoding: identity` is set explicitly so range offsets cannot shift.

## 2. Engine limitations (implemented fallback in brackets)

**A server that ignores `Range` is never segmented**
→ [automatic and manual downloads both run as one plain stream through the
engine whenever the preflight reports a known size]. The same stream path is
used when the server supports ranges but sent no strong validator: without a
validator a resumed offset could splice two versions of the file, so the
engine never resumes a stream — an interrupted stream job discards its
partial bytes and a retry starts the file from zero. The dashboard does not
yet warn "this will restart from the beginning" before the retry. Verified
end to end by `a_server_without_ranges_downloads_as_one_stream` and browser
scenario 3.

**A chunked response with no complete length is not taken over**
→ [`RANGE_UNSUPPORTED` fallback to the browser]. The engine requires a known
total size before it creates a `.part` file: without it, neither range offsets
nor a final size check can be validated, so the browser keeps the file.

**A private/loopback download needs an advanced opt-in with no dashboard control**
→ [manual downloads to private addresses are refused with `SSRF_BLOCKED`]. The
engine setting `allowPrivateNetworkManual` exists (and the extension forwards
it), but the dashboard has no checkbox for it; it can only be set through the
settings message. Automatic capture never allows a non-public address. This is
deliberate for Gate 0, and browser scenario 3 uses the message to enable it.

**DNS-rebinding window between policy check and connection**
→ [every hop is re-resolved and re-checked; automatic mode refuses
non-public addresses]. `reqwest` resolves the name again for the actual
connection, so a name that changes its answer between the engine's check and
the client's connect is not fully closed. Closing it completely needs a custom
DNS resolver/connector in `reqwest`; the current guard is the per-hop check
plus the literal-address check.

**Global speed limit is stored but not enforced**
→ [per-download limit is enforced]. `globalSpeedLimitBps` is persisted and
validated, but only the per-download token bucket is applied to workers.

**Adaptive concurrency (ENG-021, P1) is not implemented**
→ [fixed worker count from settings, capped by file size and hard limits].
429/503 responses do back off with `Retry-After`, but the worker count is not
reduced automatically.

**A partial file from a weaker validator is never continued**
→ [restart from zero or browser fallback]. A job whose `validator_kind` is
`none` or `weak-etag` is marked "not resumable"; the dashboard shows that.

**The connection count is a ceiling, not a bandwidth guarantee**
→ [16 sockets per file, eight by default, and a shared queue of segments]. A
168 MiB internet transfer over 16 sockets completed at 1.44 MiB/s
(11.6 Mbit/s), while a 100 MiB loopback transfer over the same engine reached
14–18 MiB/s: on this line the engine is not the limit, the ISP is. More sockets
help only while the line has spare capacity and the server does not throttle
per client. A public mirror that answered `429` (`SERVER_RATE_LIMITED`) ended a
measured transfer after one segment; the engine obeyed the response and backed
off instead of hammering. The 64-permit global budget is enforced in the engine
(`MAX_GLOBAL_WORKERS`), so many simultaneous jobs cannot open an unbounded
number of connections.

## 3. Browser-integration limitations

**Open / show in folder go through the native host**
→ Chrome's API does not accept an engine file path, so the dashboard asks the
host for `file.open` / `file.show` on the job's own destination (the host
refuses a path that is not the one stored for that job). The destination path
stays visible in the details sheet as well.

**Automatic capture needs site access up front (a PRD deviation)**
→ [eligible downloads are taken over without pasting a link]. The PRD (line 134)
plans `webRequest` and host access as *optional* permissions requested from
the dashboard. Chrome only grants those from a user gesture, so a fresh install
would have to click "Automatic capture" and accept a prompt before any
download could be taken over. To meet the "no copying the link" requirement
the manifest declares them as required, and Chrome shows its explanation once
at install. The extension still checks `permissions.contains` before observing,
and an observed body-carrying method (POST/PUT/PATCH/DELETE), an exclusion,
incognito, a danger state or an unknown engine state keeps the download in
the browser with a reason code. Downloads initiated by this extension itself
are ignored to prevent loops; downloads initiated by another extension are
eligible if they otherwise pass the same URL/method checks. A download whose
originating request was never observed (cache-served save-as, an expired
correlation window, a worker restart) is instead flagged `unverifiedMethod`:
the engine probe is the backstop — it requires a known size and refuses HTML
answers for unverified handoffs, so a POST-only form endpoint still falls back
safely.
Turning the dashboard switch off stops observation and restores the PRD's
optional behaviour for the rest of the session.

**The engine stops when the browser closes**
→ [jobs are persisted and reconcile on the next connection]. This matches
PRD 18's deferred "always-running tray service". A job that was queued or
running when the host died is reopened as `paused` (verified in browser
scenario 4: host kill, browser restart and extension reload, each resumed to a
hash-verified file).

**No installer yet**
→ [`scripts/register-host.mjs` + `cargo build --release`]. The PRD's milestone
5 installer (Inno Setup or WiX, signed) is not built here; the script registers
the host per user under `HKCU` only, with exactly one extension origin in
`allowed_origins`.

**No signed store package**
→ [`scripts/make-icons.mjs`]. The toolbar, extension-list, notification and tab
icons are generated into `extension/src/ui/icons/` (16/32/48/128) and declared
by the manifest, so Chrome shows the manager's own mark instead of its default
puzzle icon. A signed `.crx` or store listing is still out of scope.

## 3a. What the browser tests could not do on this machine

**The optional-permission prompt cannot be granted by automation**

The extension asks for `webRequest` (and host access) with
`chrome.permissions.request`, which shows a native browser prompt. Under CDP
that prompt cannot be clicked, and in headless Chrome the returned promise
never settles. Automatic capture was therefore exercised with the *same*
extension code and a manifest in which those optional permissions are declared
as required (`scripts/browser/driver.mjs: makePermissionTestBuild`). The
permission path, `permissions.contains`, `webRequest` observation, the handoff
and the engine are all real; only the prompt click is not covered. The
page-level request itself was fixed after a probe showed the old service-worker
call was rejected for lack of user activation.

**A CDP-loaded unpacked extension does not survive a browser restart**

Chrome 158 ignores `--load-extension`; the harness loads `extension/dist` with
the DevTools `Extensions.loadUnpacked` command. That load lasts one browser
session, so the restart tests load the same build again. Chrome keeps the same
id for the same profile, so the native-host registration stays valid, and
`chrome.storage.local` settings survive (proved in scenario 1).

**Brave resolves the host through the Chromium key, not its own**

Brave is Chromium, but (verified empirically on Brave 1.100.62 / Chromium 158
with `scripts/browser/diag-native.mjs`, one registry variable at a time) it
resolves native messaging hosts through
`HKCU\Software\Chromium\NativeMessagingHosts` first, falls back to the
Chrome key only when the Chromium key is absent, and never reads its own
`HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts` key. Worse,
a present Chromium key whose manifest file is missing stops resolution
entirely — there is no fallback past it. That is why a stale Chromium key
left behind by an old project path broke Brave capture even after the Brave
and Chrome keys were re-registered correctly: the extension reported the
engine as not installed, so every download stayed in Brave. The script now
writes the Chrome, Edge, Brave and Chromium keys (all pointing at the one
shared `com.bdm.host.json`), and `--browser brave` includes the Chromium and
Chrome keys for the same reason; the bundle test suites also restore the
previous registration when they finish, so a test profile's extension id no
longer replaces a real one.

Verified with Brave 1.100.62 (Chromium 158) on the same unpacked
`extension/dist` (same path-based id `hejcicaboodle…`, so one manifest serves
both browsers): `BDM_CHROME_PATH=<brave.exe> node scripts/browser/t1-install.mjs`
→ 15/15 (hello, `engine.status`, restart), and `t2-auto-handoff.mjs` → 19/19
(100 MB, four connections, SHA-256 equal to `curl`, browser item cancelled
after the engine accepted it).

**Edge is not installed here**

`msedge.exe` is absent from both Program Files locations. `register-host.mjs`
writes the Edge `HKCU` key, but no Edge launch, connection or download was
verified; the report claims Chrome only.

**No browser-level resume of a *browser-managed* download**

The engine's resume is verified. Resuming a paused Chrome download after a
rollback (`chrome.downloads.resume`) is exercised by the fallback path, but a
browser restart while a rollback-paused browser item exists was not tested.

## 4. What is not implemented at all

- HLS/DASH capture, `blob:`/`data:` reconstruction, POST replay (PRD non-goals).
- macOS/Linux, mobile, cloud sync, accounts, telemetry (PRD non-goals).
- The light theme (P1) and full keyboard navigation audit (P1) — the dashboard
  uses visible focus states and labelled controls, but no audit was run.
- Drag/drop queue ordering and history search/filter/sort (UI-010/UI-012, P1).
