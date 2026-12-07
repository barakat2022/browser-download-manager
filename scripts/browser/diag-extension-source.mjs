#!/usr/bin/env node
// Regression diagnostic: a second extension starts an ordinary HTTPS download.
// BDM must ignore only its own downloads, not every item with byExtensionId.
//   node scripts/browser/diag-extension-source.mjs [port]
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  browserDownloads,
  cleanup,
  click,
  fill,
  openDashboard,
  registerHost,
  restoreHost,
  snapshot,
  startBrowser,
  tempProfileDir,
  waitForJob,
  waitForStatus,
} from './driver.mjs';

const port = Number(process.argv[2] ?? 9563);
const profileDir = tempProfileDir('diag-extension-source');
const downloadDir = join(profileDir, 'downloads');
const stateDir = join(profileDir, 'state');
const helperDir = join(profileDir, 'helper-extension');
mkdirSync(helperDir, { recursive: true });
writeFileSync(
  join(helperDir, 'manifest.json'),
  `${JSON.stringify(
    {
      manifest_version: 3,
      name: 'BDM external download regression test',
      version: '1.0.0',
      permissions: ['downloads'],
    },
    null,
    2,
  )}\n`,
);
writeFileSync(
  join(helperDir, 'page.html'),
  '<!doctype html><title>External download test</title>',
);
const session = await startBrowser({
  label: 'diag-extension-source',
  profileDir,
  downloadDir,
  stateDir,
  port,
});

try {
  const { browser, extensionId } = session;
  await browser.waitForServiceWorker(extensionId, 20_000);
  registerHost(extensionId);

  const dashboard = await openDashboard(browser, extensionId);
  await dashboard.session.evaluate(
    `chrome.runtime.sendMessage({ type: 'engine.connect' })`,
    { userGesture: true },
  );
  await waitForStatus(dashboard, 'connected', 30_000);
  await click(dashboard, '#settings-toggle');
  await fill(dashboard, '#settings-dir', downloadDir);
  await click(dashboard, '#settings-save');
  await dashboard.session.waitFor(
    `document.getElementById('settings-result').textContent.length > 0`,
    { label: 'temporary download folder saved' },
  );
  await click(dashboard, '#settings-close');

  const helperId = await browser.loadUnpacked(helperDir);
  const helperPage = await browser.openExtensionPage(helperId, 'page.html');

  const url = 'https://cachefly.cachefly.net/10mb.test';
  const browserDownloadId = await helperPage.session.evaluate(
    `new Promise((resolve, reject) => chrome.downloads.download({ url: ${JSON.stringify(url)}, saveAs: false }, (id) => {
      const error = chrome.runtime.lastError?.message;
      if (error) reject(new Error(error));
      else resolve(id);
    }))`,
  );
  const job = await waitForJob(
    dashboard,
    (candidate) => candidate.filename.includes('10mb') && candidate.state === 'completed',
    { timeoutMs: 90_000, label: 'download initiated by another extension' },
  );
  const items = await browserDownloads(dashboard);
  const browserItem = items.find((item) => item.id === browserDownloadId);
  const state = await snapshot(dashboard);
  const files = existsSync(downloadDir) ? readdirSync(downloadDir) : [];
  console.log(
    JSON.stringify(
      {
        extensionId,
        helperId,
        browserDownloadId,
        byExtensionId: browserItem?.byExtensionId,
        browserState: browserItem?.state,
        browserError: browserItem?.error,
        job: { filename: job.filename, state: job.state },
        fallbacks: state?.fallbacks,
        files,
      },
      null,
      2,
    ),
  );
  if (
    browserItem?.byExtensionId !== helperId ||
    browserItem.state !== 'interrupted' ||
    browserItem.error !== 'USER_CANCELED' ||
    job.state !== 'completed' ||
    files.length !== 1
  ) {
    process.exitCode = 1;
  }
} finally {
  await session.browser.close().catch(() => {});
  restoreHost();
  cleanup(profileDir);
}
