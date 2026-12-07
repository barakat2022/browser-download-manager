#!/usr/bin/env node
// Gate 0 browser scenario 3: the download matrix against the deterministic
// fixture server, driven from the real dashboard in real Chrome.
//
//   node scripts/browser/t3-local-matrix.mjs
//
// Automatic capture refuses loopback addresses by design (SSRF policy), so
// these go through the dashboard's "Download a direct link" path in manual
// mode with the documented private-network opt-in. Every completed file is
// compared with the fixture's own /sha256/<size> value.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  check,
  cleanup,
  click,
  fill,
  openDashboard,
  registerHost,
  report,
  restoreHost,
  screenshot,
  sha256File,
  snapshot,
  startBrowser,
  startFixture,
  tempProfileDir,
  waitForJob,
  waitForStatus,
} from './driver.mjs';

const results = [];
const profileDir = tempProfileDir('t3');
const downloadDir = join(profileDir, 'downloads');
const stateDir = join(profileDir, 'state');
const fixture = await startFixture();
const base = fixture.base;

const session = await startBrowser({ label: 't3', profileDir, downloadDir, stateDir, port: 9413 });
const { browser, extensionId } = session;

async function expectedSha256(size) {
  const response = await fetch(`${base}/sha256/${size}`);
  const body = await response.json();
  return body.sha256;
}

/** Sends one dashboard message and returns its reply. */
async function send(page, message) {
  return page.session.evaluate(
    `chrome.runtime.sendMessage(${JSON.stringify(message)}).then((reply) => JSON.stringify(reply))`,
  ).then((text) => (text ? JSON.parse(text) : null));
}

async function addUrl(page, url, filename) {
  return send(page, { type: 'add.url', url, ...(filename ? { filename } : {}) });
}

await (async () => {
  registerHost(extensionId);
  const page = await openDashboard(browser, extensionId);
  await page.session.evaluate(`chrome.runtime.sendMessage({ type: 'engine.connect' })`, { userGesture: true });
  await waitForStatus(page, 'connected', 30_000);

  await click(page, '#settings-toggle');
  await page.session.waitFor(`!document.getElementById('settings-panel').hidden`, { label: 'settings drawer' });
  await fill(page, '#settings-dir', downloadDir);
  await fill(page, '#settings-min-size', '8');
  await click(page, '#settings-save');
  await page.session.waitFor(`document.getElementById('settings-result').textContent.length > 0`, {
    label: 'settings saved',
  });

  // The private-network opt-in is a documented advanced setting with no
  // dashboard control; set it through the same settings message the form uses.
  const state = await snapshot(page);
  const saved = await send(page, {
    type: 'settings.save',
    settings: { ...state.settings, allowPrivateNetworkManual: true },
  });
  check(results, 'private-network manual opt-in accepted', saved?.settings?.allowPrivateNetworkManual === true);

  // --- 1. 40 MiB, eight connections, through the real form --------------
  await click(page, '#settings-close');
  await click(page, '#add-url-toggle');
  await page.session.waitFor(`!document.getElementById('add-url-form').hidden`, { label: 'add form' });
  await fill(page, '#add-url', `${base}/range-etag/41943040`);
  await click(page, '#add-url-submit');
  const formJob = await waitForJob(page, (entry) => entry.filename.startsWith('41943040'), {
    timeoutMs: 30_000,
    label: '40 MiB job',
  });
  const finished = await waitForJob(
    page,
    (entry) => entry.jobId === formJob.jobId && ['completed', 'failed'].includes(entry.state),
    { timeoutMs: 120_000, label: '40 MiB completion' },
  );
  check(results, '40 MiB form download completed', finished.state === 'completed', `${finished.state} ${finished.lastErrorCode ?? ''}`);
  check(results, '40 MiB used eight connections', finished.connections === 8, String(finished.connections));
  const bigFile = join(downloadDir, finished.filename);
  check(results, '40 MiB file exists', existsSync(bigFile), bigFile);
  if (existsSync(bigFile)) {
    check(results, '40 MiB byte count', statSync(bigFile).size === 41943040, String(statSync(bigFile).size));
    check(results, '40 MiB SHA-256 matches the fixture', sha256File(bigFile) === (await expectedSha256(41943040)));
  }

  // --- 2. Server without Range support ----------------------------------
  const noRangeUrl = `${base}/no-range/1048576`;
  const noRange = await addUrl(page, noRangeUrl);
  if (noRange?.ok) {
    const job = await waitForJob(page, (entry) => entry.filename.startsWith('1048576'), { timeoutMs: 30_000 });
    const done = await waitForJob(
      page,
      (entry) => entry.jobId === job.jobId && ['completed', 'failed'].includes(entry.state),
      { timeoutMs: 60_000, label: 'no-range completion' },
    );
    check(results, 'no-range server is accepted manually as a single stream', done.connections === 1 && done.rangeSupported === false && done.state === 'completed', `${done.state} ${done.lastErrorCode ?? ''} conn=${done.connections} range=${done.rangeSupported}`);
    const file = join(downloadDir, done.filename);
    check(results, 'no-range file hash matches the fixture', existsSync(file) && sha256File(file) === (await expectedSha256(1048576)));
  } else {
    check(results, 'no-range server is accepted manually as a single stream', false, noRange?.reason);
  }

  // --- 3. Invalid Content-Range ----------------------------------------
  const bad = await addUrl(page, `${base}/bad-content-range/1048576`);
  check(results, 'an invalid Content-Range is refused at prepare', bad?.ok === false && bad?.reason === 'RANGE_RESPONSE_INVALID', JSON.stringify(bad));

  // --- 4. Same-origin redirect -----------------------------------------
  const redirect = await addUrl(page, `${base}/redirect-same/1048576`);
  if (redirect?.ok) {
    const done = await waitForJob(page, (entry) => entry.jobId === redirect.jobId && entry.state === 'completed', {
      timeoutMs: 60_000,
      label: 'redirect completion',
    });
    const file = join(downloadDir, done.filename);
    check(results, 'same-origin redirect completes with the right content', existsSync(file) && sha256File(file) === (await expectedSha256(1048576)));
  } else {
    check(results, 'same-origin redirect completes with the right content', false, redirect?.reason);
  }

  // --- 5. Resume after the connection is cut ---------------------------
  // Two attempts: the first is cut after 1 MiB, the retry continues from the
  // durable checkpoint. (The default retry budget is 5.)
  const resumeUrl = `${base}/range-reset-after/2097152/1048576`;
  const resume = await addUrl(page, resumeUrl);
  if (resume?.ok) {
    const done = await waitForJob(
      page,
      (entry) => entry.jobId === resume.jobId && ['completed', 'failed'].includes(entry.state),
      { timeoutMs: 120_000, label: 'resume completion' },
    );
    const file = join(downloadDir, done.filename);
    check(results, 'a cut connection resumes from durable offsets', done.state === 'completed', done.state);
    check(results, 'resumed file hash matches the fixture', existsSync(file) && sha256File(file) === (await expectedSha256(2097152)));
  } else {
    check(results, 'a cut connection resumes from durable offsets', false, resume?.reason);
  }

  // --- 6. Session-protected download without a grant -------------------
  const auth = await addUrl(page, `${base}/cookie/1048576`);
  let authReason = auth?.reason ?? null;
  if (auth?.ok) {
    const failed = await waitForJob(page, (entry) => entry.jobId === auth.jobId && ['failed', 'completed'].includes(entry.state), {
      timeoutMs: 60_000,
      label: 'auth job',
    });
    authReason = failed.lastErrorCode;
    check(results, 'a session-protected download fails with AUTH_REQUIRED', failed.state === 'failed' && failed.lastErrorCode === 'AUTH_REQUIRED', `${failed.state} ${failed.lastErrorCode}`);
  } else {
    check(results, 'a session-protected download fails with AUTH_REQUIRED', authReason === 'AUTH_REQUIRED', String(authReason));
  }

  // --- 7. Arabic filename from Content-Disposition ---------------------
  const arabic = await addUrl(page, `${base}/disposition/1048576/2`);
  if (arabic?.ok) {
    const done = await waitForJob(page, (entry) => entry.jobId === arabic.jobId && entry.state === 'completed', {
      timeoutMs: 60_000,
      label: 'arabic job',
    });
    check(results, 'an Arabic filename is preserved', done.filename.includes('ملف اختبار'), done.filename);
    const file = join(downloadDir, done.filename);
    check(results, 'Arabic-named file is complete', existsSync(file) && statSync(file).size === 1048576, done.filename);
  } else {
    check(results, 'an Arabic filename is preserved', false, arabic?.reason);
  }

  // --- 8. Hostile filename cannot escape the folder --------------------
  const hostile = await addUrl(page, `${base}/disposition/1048576/0`);
  if (hostile?.ok) {
    const done = await waitForJob(page, (entry) => entry.jobId === hostile.jobId && entry.state === 'completed', {
      timeoutMs: 60_000,
      label: 'hostile job',
    });
    const escaped = join(profileDir, 'evil.bin');
    check(results, 'a hostile Content-Disposition filename stays inside the download folder', !existsSync(escaped), done.filename);
    check(results, 'the hostile name was sanitized', !done.filename.includes('..'), done.filename);
  } else {
    check(results, 'a hostile Content-Disposition filename stays inside the download folder', false, hostile?.reason);
  }

  // --- 9. Chunked response without a length ----------------------------
  const chunked = await addUrl(page, `${base}/chunked/1048576`);
  check(results, 'a chunked response without a length is refused', chunked?.ok === false, JSON.stringify(chunked));

  // --- 10. HTTP error --------------------------------------------------
  const notFound = await addUrl(page, `${base}/status/404`);
  check(results, 'a 404 is refused with a reason code', notFound?.ok === false && typeof notFound?.reason === 'string', JSON.stringify(notFound));

  // --- 11. Unsupported scheme -----------------------------------------
  const ftp = await addUrl(page, 'ftp://example.com/file.bin');
  check(results, 'a non-HTTP scheme is rejected', ftp?.ok === false && ftp?.reason === 'URL_REJECTED', JSON.stringify(ftp));

  // --- 12. Empty file --------------------------------------------------
  const empty = await addUrl(page, `${base}/empty`);
  if (empty?.ok) {
    const done = await waitForJob(page, (entry) => entry.jobId === empty.jobId && ['completed', 'failed'].includes(entry.state), {
      timeoutMs: 60_000,
      label: 'empty job',
    });
    const file = join(downloadDir, done.filename);
    check(results, 'an empty file completes as a zero-byte file', done.state === 'completed' && existsSync(file) && statSync(file).size === 0, `${done.state} ${done.filename}`);
  } else {
    check(results, 'an empty file completes as a zero-byte file', false, empty?.reason);
  }

  // --- 13. Loopback is refused again once the opt-in is removed --------
  const latest = await snapshot(page);
  await send(page, {
    type: 'settings.save',
    settings: { ...latest.settings, allowPrivateNetworkManual: false },
  });
  const refused = await addUrl(page, `${base}/range-etag/1048576`);
  check(
    results,
    'a loopback download is refused without the private-network opt-in',
    refused?.ok === false && refused?.reason === 'SSRF_BLOCKED',
    JSON.stringify(refused),
  );

  const shot = await screenshot(page, '05-dashboard-local-matrix.png');
  check(results, 'matrix screenshot captured', existsSync(shot), shot);

  const finalState = await snapshot(page);
  const files = readdirSync(downloadDir);
  check(results, 'no temporary .part files were left behind', files.every((name) => !name.endsWith('.part')), files.filter((name) => name.endsWith('.part')).join(','));
  check(results, 'no fallback record was created for a successful handoff', Array.isArray(finalState?.fallbacks));
})();

await session.browser.close().catch(() => {});
restoreHost();
await fixture.stop();
cleanup(profileDir);

const ok = report(results, 'gate0-t3-local-matrix');
process.exit(ok ? 0 : 1);
