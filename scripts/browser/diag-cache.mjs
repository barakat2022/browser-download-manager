#!/usr/bin/env node
// Diagnostic: unobserved download. The page fetches the file (observed),
// we wait past the 30 s correlation window, then click the anchor: at
// download creation there is no usable observation (cache-served save).
// Capture must still happen via the unverified path with the engine probe
// as backstop.   node scripts/browser/diag-cache.mjs [port]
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

const port = Number(process.argv[2] ?? 9550);
const profileDir = tempProfileDir('diag-cache');
const downloadDir = join(profileDir, 'downloads');
const stateDir = join(profileDir, 'state');
const session = await startBrowser({ label: 'diag-cache', profileDir, downloadDir, stateDir, port });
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

  // Observe a GET for the file URL, then outlive the correlation window.
  await page.evaluate(
    `fetch(document.getElementById('dl').href).then((r) => r.arrayBuffer()).then((b) => { window.__fetched = b.byteLength; })`,
  );
  await page.waitFor(`window.__fetched === 10485760`, { label: 'preload fetch finished', timeoutMs: 60000 });
  console.log('preloaded; waiting 35s for the observation to age out');
  await new Promise((resolve) => setTimeout(resolve, 35_000));

  await page.evaluate(`document.getElementById('dl').click()`);

  let state = null;
  for (let attempt = 0; attempt < 40; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    state = await snapshot(dashboard);
    if (state?.jobs?.some((job) => job.state === 'completed')) break;
    if (state?.fallbacks?.some((f) => f.host === 'cachefly.cachefly.net')) break;
  }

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
