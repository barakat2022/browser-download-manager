#!/usr/bin/env node
// Diagnostic: reproduce a real-world link click (not a top-level navigation)
// in an isolated Brave profile and report whether automatic capture took the
// download over, plus the recorded fallback reason when it did not.
//   node scripts/browser/diag-click.mjs [port]
import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  cleanup,
  configureDownloadDirectory,
  registerHost,
  restoreHost,
  snapshot,
  startBrowser,
  tempProfileDir,
} from './driver.mjs';

const port = Number(process.argv[2] ?? 9520);
const profileDir = tempProfileDir('diag-click');
const downloadDir = join(profileDir, 'downloads');
const stateDir = join(profileDir, 'state');
const session = await startBrowser({ label: 'diag-click', profileDir, downloadDir, stateDir, port });
let pageServer = null;
try {
  const { browser, extensionId } = session;
  await browser.waitForServiceWorker(extensionId, 20_000);
  registerHost(extensionId);
  const dashboard = await configureDownloadDirectory(browser, extensionId, downloadDir);

  pageServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<a id="dl" href="https://cachefly.cachefly.net/10mb.test">download</a>');
  });
  await new Promise((resolve) => pageServer.listen(0, '127.0.0.1', resolve));
  const pagePort = pageServer.address().port;
  const page = await browser.newPage(`http://127.0.0.1:${pagePort}/`);
  await page.waitFor(`document.getElementById('dl') !== null`, { label: 'anchor rendered' });
  await page.evaluate(`document.getElementById('dl').click()`);

  // Give the handoff + engine transfer a chance to finish the 10 MB file.
  let state = null;
  for (let attempt = 0; attempt < 40; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    state = await snapshot(dashboard);
    const done = state?.jobs?.some((job) => job.state === 'completed');
    if (done) break;
  }

  const consoleLines = (browser.options.log ?? [])
    .join('')
    .split(/\r?\n/)
    .filter((line) => line.includes('CONSOLE') || line.includes('[bdm]'))
    .slice(-10);
  if (consoleLines.length > 0) console.log(`browser console:\n${consoleLines.join('\n')}`);
  const files = existsSync(downloadDir) ? readdirSync(downloadDir) : [];
  console.log(
    JSON.stringify(
      {
        status: state?.status,
        jobs: state?.jobs?.map((job) => ({ state: job.state, filename: job.filename })),
        fallbacks: state?.fallbacks,
        filesInDownloadDir: files,
      },
      null,
      2,
    ),
  );
} finally {
  await session.browser.close().catch(() => {});
  pageServer?.close();
  restoreHost();
  cleanup(profileDir);
}
