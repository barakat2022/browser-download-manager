#!/usr/bin/env node
// Gate 0 browser scenario 2: automatic handoff of a real browser download.
//
//   node scripts/browser/t2-auto-handoff.mjs [url]
//
// The engine's SSRF policy forbids loopback/private addresses for automatic
// capture, so this scenario navigates to a public file that answers 206 with a
// usable validator and is large enough for the default eight connections:
// CacheFly's 100 MB test file (a CDN built for this, direct 206, no redirect,
// strong Last-Modified). Integrity and size are checked against an
// independent curl download of the same URL, so nothing is hardcoded.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  browserDownloads,
  check,
  cleanup,
  click,
  curlDownload,
  fill,
  makePermissionTestBuild,
  openDashboard,
  registerHost,
  report,
  restoreHost,
  screenshot,
  sha256File,
  snapshot,
  startBrowser,
  tempProfileDir,
  waitForJob,
  waitForStatus,
} from './driver.mjs';

const url = process.argv[2] ?? 'https://cachefly.cachefly.net/100mb.test';
const smallUrl = 'https://cachefly.cachefly.net/10mb.test';
const results = [];
const profileDir = tempProfileDir('t2');
const downloadDir = join(profileDir, 'downloads');
const stateDir = join(profileDir, 'state');
const baselineDir = join(profileDir, 'baseline');

// Automatic capture needs site access (`webRequest` + host permissions), which
// the manifest declares as required so a new install takes downloads over
// without pasting a link. This build keeps that shape (the permission copy step
// below is a no-op then).
const testExtension = makePermissionTestBuild('t2');
const session = await startBrowser({
  label: 't2',
  profileDir,
  downloadDir,
  stateDir,
  port: 9412,
  extensionDir: testExtension,
});
const { browser, extensionId } = session;

try {
  registerHost(extensionId);
  const page = await openDashboard(browser, extensionId);
  await page.session.evaluate(`chrome.runtime.sendMessage({ type: 'engine.connect' })`, { userGesture: true });
  await waitForStatus(page, 'connected', 30_000);

  // Use the real settings form: download folder and the 8 MiB segmentation
  // threshold (the minimum the engine accepts).
  await click(page, '#settings-toggle');
  await fill(page, '#settings-dir', downloadDir);
  await fill(page, '#settings-min-size', '8');
  await click(page, '#settings-save');
  await page.session.waitFor(`document.getElementById('settings-result').textContent.length > 0`, {
    label: 'settings saved',
  });

  // Automatic capture is on after installation. The toggle turns it off and
  // then on again, so both directions go through the real control.
  await click(page, '#settings-auto-capture');
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const switchedOff = await snapshot(page);
  check(
    results,
    'the dashboard can turn automatic capture off',
    switchedOff?.autoCapture === false && switchedOff?.watching === false,
    `autoCapture=${switchedOff?.autoCapture} watching=${switchedOff?.watching}`,
  );
  await click(page, '#settings-auto-capture');
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const afterToggle = await snapshot(page);
  const permission = await page.session.evaluate(
    `chrome.permissions.contains({ permissions: ['webRequest'], origins: ['http://*/*', 'https://*/*'] })`,
  );
  check(
    results,
    'automatic capture enabled through the dashboard (permission pre-granted in the test build)',
    permission === true && afterToggle?.autoCapture === true && afterToggle?.watching === true,
    `autoCapture=${afterToggle?.autoCapture} watching=${afterToggle?.watching} contains=${permission}`,
  );
  await click(page, '#settings-close');

  // Trigger a real browser download by navigating to the file.
  const tab = await browser.newPage('about:blank');
  await tab.send('Page.navigate', { url });

  const downloadItem = await (async () => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const items = await browserDownloads(page);
      if (items.length > 0) return items[0];
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return null;
  })();
  check(results, 'Chrome created a download for the navigation', Boolean(downloadItem), JSON.stringify(downloadItem));

  let job = null;
  try {
    job = await waitForJob(page, (entry) => entry.filename.endsWith('.test'), { timeoutMs: 30_000, label: 'engine job' });
    check(results, 'engine accepted the handoff (job exists)', true, `${job.jobId} ${job.state}`);
  } catch (error) {
    const state = await snapshot(page);
    check(results, 'engine accepted the handoff (job exists)', false, `${error.message} | fallbacks=${JSON.stringify(state?.fallbacks)}`);
    throw error;
  }

  // Capture a mid-transfer screenshot with real progress and speed. Poll
  // instead of sleeping a fixed time: a fast link can finish 100 MiB before
  // a 4 s sleep ends, and then no live progress event is left to observe.
  let midProgress = null;
  const progressDeadline = Date.now() + 20_000;
  while (Date.now() < progressDeadline) {
    const state = await snapshot(page);
    const candidate = state?.progress?.find((entry) => entry.jobId === job.jobId);
    if (candidate && candidate.bytes > 0) {
      midProgress = candidate;
      break;
    }
    const now = state?.jobs?.find((entry) => entry.jobId === job.jobId);
    if (now && ['completed', 'failed'].includes(now.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  check(
    results,
    'dashboard receives live progress from the engine',
    Boolean(midProgress) && midProgress.bytes > 0,
    `bytes=${midProgress?.bytes} speed=${midProgress?.speedBps}`,
  );
  const midShot = await screenshot(page, '03-dashboard-auto-handoff-progress.png');
  check(results, 'mid-transfer screenshot captured', existsSync(midShot), midShot);

  job = await waitForJob(
    page,
    (entry) => entry.jobId === job.jobId && ['completed', 'failed'].includes(entry.state),
    { timeoutMs: 180_000, label: 'job terminal state' },
  );
  check(results, 'engine download completed', job.state === 'completed', `${job.state} ${job.lastErrorCode ?? ''}`);
  check(results, 'job used the default eight connections', job.connections === 8, String(job.connections));
  check(results, 'job reports range support', job.rangeSupported === true, String(job.rangeSupported));
  const files = existsSync(downloadDir) ? readdirSync(downloadDir).filter((name) => !name.endsWith('.part')) : [];
  check(results, 'exactly one final file in the download folder', files.length === 1, files.join(','));
  const finalFile = join(downloadDir, files[0] ?? 'missing');
  check(results, 'final file exists', existsSync(finalFile), finalFile);
  if (existsSync(finalFile)) {
    const engineHash = sha256File(finalFile);
    curlDownload(url, join(baselineDir, 'baseline.dat'));
    const baselineSize = statSync(join(baselineDir, 'baseline.dat')).size;
    const baselineHash = sha256File(join(baselineDir, 'baseline.dat'));
    check(
      results,
      'job size matches an independent download',
      baselineSize > 0 && job.size === baselineSize && statSync(finalFile).size === baselineSize,
      `${job.size} / ${statSync(finalFile).size} vs ${baselineSize}`,
    );
    check(results, 'SHA-256 matches an independent download of the same URL', engineHash === baselineHash, `${engineHash}`);
    check(results, 'job reports the same SHA-256', job.sha256 === engineHash, `${job.sha256}`);
  }

  const items = await browserDownloads(page);
  const browserItem = items.find((item) => item.id === downloadItem?.id) ?? items[0];
  check(
    results,
    'browser download was cancelled only after the engine accepted it',
    browserItem?.state === 'interrupted' && browserItem?.error === 'USER_CANCELED',
    JSON.stringify(browserItem),
  );

  // Show the completed list (the default tab is Active).
  await page.session.evaluate(`document.querySelectorAll('#tabs button')[3]?.click()`);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const shot = await screenshot(page, '04-dashboard-auto-handoff-complete.png');
  check(results, 'completed-handoff screenshot captured', existsSync(shot), shot);

  // A second, smaller download must land next to the first without touching it.
  const firstSize = statSync(finalFile).size;
  const firstHash = sha256File(finalFile);
  const tab2 = await browser.newPage('about:blank');
  await tab2.send('Page.navigate', { url: smallUrl });
  const second = await waitForJob(
    page,
    (entry) => entry.jobId !== job.jobId && entry.filename.includes('10mb') && entry.state === 'completed',
    { timeoutMs: 120_000, label: 'second job' },
  );
  const after = readdirSync(downloadDir).filter((name) => !name.endsWith('.part')).sort();
  check(results, 'a second download keeps both files', after.length === 2, after.join(','));
  check(
    results,
    'the first file is untouched by the second download',
    statSync(finalFile).size === firstSize && sha256File(finalFile) === firstHash,
    `${firstSize} bytes`,
  );
  check(results, 'second job is completed', second.state === 'completed', second.state);
} finally {
  await session.browser.close().catch(() => {});
  restoreHost();
  cleanup(profileDir);
}

const ok = report(results, 'gate0-t2-auto-handoff');
process.exit(ok ? 0 : 1);
