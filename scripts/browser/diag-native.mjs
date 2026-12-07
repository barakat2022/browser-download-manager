#!/usr/bin/env node
// Diagnostic: launch Brave/Chrome in an isolated profile with the built
// extension, WITHOUT registering anything, and report the engine status the
// service worker reaches using whatever registry state already exists.
//   node scripts/browser/diag-native.mjs [port]
import { join } from 'node:path';
import { cleanup, openDashboard, snapshot, startBrowser, tempProfileDir } from './driver.mjs';

const port = Number(process.argv[2] ?? 9497);
const profileDir = tempProfileDir('diag');
const downloadDir = join(profileDir, 'downloads');
const stateDir = join(profileDir, 'state');
const session = await startBrowser({ label: 'diag', profileDir, downloadDir, stateDir, port });
try {
  const { browser, extensionId } = session;
  await browser.waitForServiceWorker(extensionId, 20_000);
  const page = await openDashboard(browser, extensionId);
  const connect = await page.session.evaluate(
    `chrome.runtime.sendMessage({ type: 'engine.connect' })`,
    { userGesture: true },
  );
  // Give the bridge a moment to settle into its final status.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const state = await snapshot(page);
  console.log(JSON.stringify({ extensionId, connect, status: state?.status, autoCapture: state?.autoCapture }));
  const log = (browser.options.log ?? []).join('');
  const interesting = log
    .split(/\r?\n/)
    .filter((line) => line.includes('[bdm]') || line.includes('CONSOLE') || /native messaging/i.test(line))
    .slice(-8);
  if (interesting.length > 0) console.log(`browser log:\n${interesting.join('\n')}`);
} finally {
  await session.browser.close().catch(() => {});
  cleanup(profileDir);
}
