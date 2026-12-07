#!/usr/bin/env node
// Gate 0 browser scenario 4: recovery.
//
//   node scripts/browser/t4-recovery.mjs
//
// Each case starts a real 40 MiB range download, interrupts it through a
// different failure (host process killed, browser closed, extension reloaded),
// then reconnects and resumes. The file hash must match the fixture and there
// must never be a second job for the same download.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  check,
  cleanup,
  click,
  extensionPath,
  fill,
  openDashboard,
  registerHost,
  report,
  restoreHost,
  sha256File,
  snapshot,
  startBrowser,
  startFixture,
  tempProfileDir,
  waitForJob,
  waitForStatus,
  sleep,
} from './driver.mjs';

const results = [];
const profileDir = tempProfileDir('t4');
const downloadDir = join(profileDir, 'downloads');
const stateDir = join(profileDir, 'state');
const fixture = await startFixture();
const base = fixture.base;
const SIZE = 41943040;
const THROTTLE_BPS = 262144; // 256 KiB/s keeps the job alive while it is interrupted

let session = await startBrowser({ label: 't4', profileDir, downloadDir, stateDir, port: 9414 });

async function send(page, message) {
  return page.session.evaluate(
    `chrome.runtime.sendMessage(${JSON.stringify(message)}).then((reply) => JSON.stringify(reply))`,
  ).then((text) => (text ? JSON.parse(text) : null));
}

async function setSpeedLimit(page, bps) {
  const state = await snapshot(page);
  return send(page, {
    type: 'settings.save',
    settings: { ...state.settings, perDownloadSpeedLimitBps: bps },
  });
}

async function startThrottledJob(page, label) {
  await setSpeedLimit(page, THROTTLE_BPS);
  const reply = await send(page, { type: 'add.url', url: `${base}/range-etag/${SIZE}` });
  if (!reply?.ok) throw new Error(`could not start ${label}: ${JSON.stringify(reply)}`);
  // Wait until the transfer has actually committed some bytes.
  await waitForJob(
    page,
    (entry) => entry.jobId === reply.jobId && entry.bytesCommitted > 0,
    { timeoutMs: 30_000, label: `${label} progress` },
  );
  return reply.jobId;
}

async function resumeAndVerify(page, jobId, label, jobCountForName) {
  await setSpeedLimit(page, null);
  const resumed = await send(page, { type: 'jobs.action', action: 'resume', jobId });
  check(results, `${label}: resume accepted`, resumed?.ok === true, JSON.stringify(resumed));
  const done = await waitForJob(
    page,
    (entry) => entry.jobId === jobId && ['completed', 'failed'].includes(entry.state),
    { timeoutMs: 120_000, label: `${label} completion` },
  );
  check(results, `${label}: job completed after recovery`, done.state === 'completed', `${done.state} ${done.lastErrorCode ?? ''}`);
  const file = join(downloadDir, done.filename);
  const expected = await fetch(`${base}/sha256/${SIZE}`).then((response) => response.json());
  check(results, `${label}: file hash matches the fixture`, existsSync(file) && sha256File(file) === expected.sha256);
  const state = await snapshot(page);
  const sameName = state.jobs.filter((entry) => entry.filename === done.filename);
  check(results, `${label}: exactly one job for the file`, sameName.length === 1, `${sameName.length}`);
  check(results, `${label}: no duplicate final files`, jobCountForName());
}

await (async () => {
  registerHost(session.extensionId);
  let page = await openDashboard(session.browser, session.extensionId);
  await page.session.evaluate(`chrome.runtime.sendMessage({ type: 'engine.connect' })`, { userGesture: true });
  await waitForStatus(page, 'connected', 30_000);
  await click(page, '#settings-toggle');
  await page.session.waitFor(`!document.getElementById('settings-panel').hidden`, { label: 'settings drawer' });
  await fill(page, '#settings-dir', downloadDir);
  await click(page, '#settings-save');
  await page.session.waitFor(`document.getElementById('settings-result').textContent.length > 0`);
  const state = await snapshot(page);
  await send(page, { type: 'settings.save', settings: { ...state.settings, allowPrivateNetworkManual: true } });

  // --- A. the native host process is killed mid-transfer ---------------
  let jobId = await startThrottledJob(page, 'host kill');
  const killOutput = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(process.cwd(), 'scripts', 'browser', 'kill-host.ps1')],
    { encoding: 'utf8' },
  );
  check(results, 'host kill: the native host process was stopped', /stopped \d+ host/.test(killOutput), killOutput.trim());
  // The bridge reconnects on its own (bounded backoff), which is also what a
  // real host crash looks like to the user.
  await waitForStatus(page, 'connected', 40_000);
  check(results, 'host kill: the extension reconnects without a manual step', true);
  const recovered = await waitForJob(page, (entry) => entry.jobId === jobId, { timeoutMs: 30_000 });
  check(results, 'host kill: interrupted job is recovered as paused', recovered.state === 'paused', recovered.state);
  await resumeAndVerify(page, jobId, 'host kill', () => readdirSync(downloadDir).filter((name) => name.endsWith('.part')).length === 0);

  // --- B. the browser is closed mid-transfer ---------------------------
  jobId = await startThrottledJob(page, 'browser restart');
  await session.browser.close();
  await sleep(1_000);
  session = await startBrowser({
    label: 't4',
    profileDir,
    downloadDir,
    stateDir,
    port: 9414,
    reuse: true,
  });
  page = await openDashboard(session.browser, session.extensionId);
  await page.session.evaluate(`chrome.runtime.sendMessage({ type: 'engine.connect' })`, { userGesture: true });
  await waitForStatus(page, 'connected', 40_000);
  const afterRestart = await waitForJob(page, (entry) => entry.jobId === jobId, { timeoutMs: 30_000 });
  check(results, 'browser restart: job survives and is paused', afterRestart.state === 'paused', afterRestart.state);
  await resumeAndVerify(page, jobId, 'browser restart', () => readdirSync(downloadDir).filter((name) => name.endsWith('.part')).length === 0);

  // --- C. the MV3 service worker is terminated mid-transfer -----------
  // A full extension reload is not reproducible for a CDP-loaded unpacked
  // extension (Chrome unloads it and cannot load it again in the same session),
  // so the worker itself is terminated. The observable failure is the same one
  // a reload causes: the service worker and its native port disappear while
  // the engine keeps downloading.
  jobId = await startThrottledJob(page, 'worker restart');
  const worker = await session.browser.waitForServiceWorker(session.extensionId, 10_000);
  check(results, 'extension reload: the service worker was running', Boolean(worker), worker?.url ?? 'none');
  const workerSession = await session.browser.attach(worker.targetId);
  let stopped = false;
  try {
    await workerSession.send('ServiceWorker.stopAllWorkers');
    stopped = true;
  } catch {
    try {
      await session.browser.connection.send('ServiceWorker.stopAllWorkers');
      stopped = true;
    } catch {
      await session.browser.connection.send('Target.closeTarget', { targetId: worker.targetId });
      stopped = true;
    }
  }
  check(results, 'extension reload: the service worker was terminated', stopped);
  await sleep(2_500);
  page = await openDashboard(session.browser, session.extensionId);
  await page.session.evaluate(`chrome.runtime.sendMessage({ type: 'engine.connect' })`, { userGesture: true });
  await waitForStatus(page, 'connected', 40_000);
  const afterReload = await waitForJob(page, (entry) => entry.jobId === jobId, { timeoutMs: 30_000 });
  check(results, 'extension reload: job survives the worker restart', ['paused', 'downloading', 'completed'].includes(afterReload.state), afterReload.state);
  await resumeAndVerify(page, jobId, 'extension reload', () => readdirSync(downloadDir).filter((name) => name.endsWith('.part')).length === 0);
})();

await session.browser.close().catch(() => {});
restoreHost();
await fixture.stop();
cleanup(profileDir);

const ok = report(results, 'gate0-t4-recovery');
process.exit(ok ? 0 : 1);
