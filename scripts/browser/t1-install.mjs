#!/usr/bin/env node
// Gate 0 browser scenario 1: installation, native messaging and settings.
//
//   node scripts/browser/t1-install.mjs
//
// Proves, against real Chrome:
//   * the unpacked extension loads and its service worker runs;
//   * the release native host answers over Native Messaging;
//   * the registration points at the release binary and exactly one origin;
//   * a cold browser restart reconnects without any manual step;
//   * the dashboard settings form pushes the download folder to the engine.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import {
  check,
  cleanup,
  click,
  engineStatus,
  evidenceDir,
  fill,
  hostExe,
  openDashboard,
  registerHost,
  report,
  restoreHost,
  screenshot,
  snapshot,
  startBrowser,
  tempProfileDir,
  waitForStatus,
} from './driver.mjs';

const results = [];
const profileDir = tempProfileDir('t1');
const downloadDir = join(profileDir, 'downloads');
const stateDir = join(profileDir, 'state');

let session = await startBrowser({
  label: 't1',
  profileDir,
  downloadDir,
  stateDir,
  port: 9411,
});

try {
  const { browser, extensionId } = session;
  const worker = await browser.waitForServiceWorker(extensionId, 20_000);
  check(results, 'extension loaded and service worker running', Boolean(worker), worker?.url ?? 'no worker');

  const registration = registerHost(extensionId);
  const hostManifest = join(process.cwd(), 'native', 'target', 'com.bdm.host.json');
  const manifest = JSON.parse(readFileSync(hostManifest, 'utf8'));
  check(results, 'host manifest path is the release binary', manifest.path === hostExe, manifest.path);
  check(results, 'host manifest has type stdio', manifest.type === 'stdio', manifest.type);
  check(
    results,
    'host manifest allows exactly one extension origin',
    manifest.allowed_origins.length === 1 && manifest.allowed_origins[0] === `chrome-extension://${extensionId}/`,
    JSON.stringify(manifest.allowed_origins),
  );
  check(results, 'registration script reported success', registration.includes('registered com.bdm.host'));

  let page = await openDashboard(browser, extensionId);
  await page.session.evaluate(
    `chrome.runtime.sendMessage({ type: 'engine.connect' })`,
    { userGesture: true },
  );
  await waitForStatus(page, 'connected', 30_000);
  check(results, 'engine connects from the browser (hello over Native Messaging)', true);
  check(results, 'release host binary exists', existsSync(hostExe), hostExe);

  // Persist the download folder through the real settings form.
  await click(page, '#settings-toggle');
  await fill(page, '#settings-dir', downloadDir);
  await click(page, '#settings-save');
  await page.session.waitFor(`document.getElementById('settings-result').textContent.length > 0`, {
    label: 'settings saved',
  });
  await click(page, '#settings-close');
  const state = await snapshot(page);
  check(results, 'dashboard settings pushed the download folder', state.settings.downloadDir === downloadDir, state.settings.downloadDir);

  const engineSettings = await page.session.evaluate(
    `chrome.runtime.sendMessage({ type: 'engine.status' }).then((reply) => JSON.stringify(reply))`,
  );
  check(results, 'engine answers engine.status', Boolean(engineSettings), String(engineSettings).slice(0, 120));

  const shot = await screenshot(page, '01-dashboard-connected-en.png');
  check(results, 'dashboard screenshot captured', existsSync(shot), shot);

  // Cold restart: close Chrome, reopen the same profile, expect a reconnect
  // without registering anything again.
  await browser.close();
  session = await startBrowser({
    label: 't1',
    profileDir,
    downloadDir,
    stateDir,
    port: 9411,
    reuse: true,
  });
  check(
    results,
    'extension id is stable across a browser restart',
    session.extensionId === extensionId,
    `${extensionId} -> ${session.extensionId}`,
  );
  page = await openDashboard(session.browser, session.extensionId);
  try {
    await waitForStatus(page, 'connected', 20_000);
    check(results, 'cold browser restart reconnects to the host automatically', true);
  } catch (error) {
    check(results, 'cold browser restart reconnects to the host automatically', false, error.message);
  }
  const afterRestart = await snapshot(page);
  check(
    results,
    'settings survived the restart',
    afterRestart?.settings?.downloadDir === downloadDir,
    afterRestart?.settings?.downloadDir,
  );
  const shots = await screenshot(page, '02-dashboard-after-restart.png');
  check(results, 'post-restart screenshot captured', existsSync(shots), shots);

  // State directory: the engine really wrote SQLite under BDM_STATE_DIR.
  const stateFiles = existsSync(stateDir) ? readdirSync(stateDir) : [];
  check(results, 'engine state written under BDM_STATE_DIR', stateFiles.includes('state.sqlite'), stateFiles.join(','));
} finally {
  await session.browser.close().catch(() => {});
  restoreHost();
  cleanup(profileDir);
}

const ok = report(results, 'gate0-t1-install');
process.exit(ok ? 0 : 1);
