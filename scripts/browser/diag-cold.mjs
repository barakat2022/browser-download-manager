#!/usr/bin/env node
// Diagnostic: cold service-worker click capture. Loads the extension, waits
// until the worker target disappears (idle termination), then clicks a real
// anchor to a public file. Reports the captured job or the fallback reason.
//   node scripts/browser/diag-cold.mjs [port]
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

const port = Number(process.argv[2] ?? 9540);
const profileDir = tempProfileDir('diag-cold');
const downloadDir = join(profileDir, 'downloads');
const stateDir = join(profileDir, 'state');
const session = await startBrowser({ label: 'diag-cold', profileDir, downloadDir, stateDir, port });
let pageServer = null;
try {
  const { browser, extensionId } = session;
  const worker = await browser.waitForServiceWorker(extensionId, 20_000);
  registerHost(extensionId);
  const dashboard = await configureDownloadDirectory(browser, extensionId, downloadDir);
  console.log('worker initially up');

  // Force the worker stopped, then let the click's request wake it: this is
  // the cold-start path a real browser takes after idle termination.
  const workerSession = await browser.attach(worker.targetId);
  try {
    await workerSession.send('Runtime.terminateExecution');
    console.log('worker execution terminated');
  } catch (error) {
    console.log(`terminateExecution failed: ${error.message}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));

  pageServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<a id="dl" href="https://cachefly.cachefly.net/10mb.test">download</a>');
  });
  await new Promise((resolve) => pageServer.listen(0, '127.0.0.1', resolve));
  const pagePort = pageServer.address().port;
  const page = await browser.newPage(`http://127.0.0.1:${pagePort}/`);
  await page.waitFor(`document.getElementById('dl') !== null`, { label: 'anchor rendered' });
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
