// Shared driver for the Gate 0 browser tests.
//
// Every helper here talks to a real Chrome over CDP: the unpacked extension is
// loaded through the DevTools `Extensions` domain, the native host is the
// release binary, and downloads are triggered by real navigation. Nothing is
// stubbed.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { Browser, removeDir, sleep, tempProfile } from './cdp.mjs';

export const tempProfileDir = (label) => tempProfile(label);

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const extensionPath = join(root, 'extension', 'dist');
export const hostExe = join(root, 'native', 'target', 'release', 'bdm-host.exe');
export const evidenceDir = join(root, 'docs', 'evidence');

export function ensureEvidenceDir() {
  mkdirSync(evidenceDir, { recursive: true });
  return evidenceDir;
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const hostManifestPath = join(root, 'native', 'target', 'com.bdm.host.json');
let previousHostManifest = null;
let manifestBackedUp = false;

export function registerHost(extensionId) {
  // Remember the user's own registration: a test profile's extension id must
  // never be left behind as the registered origin.
  if (!manifestBackedUp) {
    previousHostManifest = existsSync(hostManifestPath) ? readFileSync(hostManifestPath, 'utf8') : null;
    manifestBackedUp = true;
  }
  return execFileSync(process.execPath, [join(root, 'scripts', 'register-host.mjs'), '--extension-id', extensionId], {
    encoding: 'utf8',
  });
}

export function unregisterHost() {
  return execFileSync(process.execPath, [join(root, 'scripts', 'register-host.mjs'), '--unregister'], {
    encoding: 'utf8',
  });
}

/** Restores whatever was registered before the test, or removes the test one. */
export function restoreHost() {
  if (!manifestBackedUp) return;
  manifestBackedUp = false;
  if (previousHostManifest === null) {
    try {
      execFileSync(process.execPath, [join(root, 'scripts', 'register-host.mjs'), '--unregister'], {
        encoding: 'utf8',
      });
    } catch {
      // Nothing was registered before, so there is nothing to keep.
    }
    return;
  }
  const origin = JSON.parse(previousHostManifest)?.allowed_origins?.[0] ?? '';
  const id = origin.replace('chrome-extension://', '').replace(/\/$/, '');
  if (!id) return;
  execFileSync(process.execPath, [join(root, 'scripts', 'register-host.mjs'), '--extension-id', id], {
    encoding: 'utf8',
  });
}

/**
 * Starts an isolated Chrome with the extension loaded through CDP.
 *
 * `BDM_STATE_DIR` is inherited by the native host Chrome launches, so the
 * engine's SQLite file stays inside the temporary profile.
 */
/**
 * Copies the built extension and declares its optional permissions as
 * required.
 *
 * Chrome shows the optional-permission prompt as native browser UI, which no
 * CDP client can click, and in headless the request never settles. Declaring
 * the same permissions up front is the only way to exercise automatic capture
 * for real. The extension code is copied byte for byte; only the manifest's
 * permission placement differs, and the report says so.
 */
export function makePermissionTestBuild(label) {
  const dir = join(tempProfile(`perm-${label}`), 'extension');
  cpSync(extensionPath, dir, { recursive: true });
  const file = join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  manifest.permissions = [...new Set([...(manifest.permissions ?? []), ...(manifest.optional_permissions ?? [])])];
  manifest.optional_permissions = [];
  manifest.host_permissions = [
    ...new Set([...(manifest.host_permissions ?? []), ...(manifest.optional_host_permissions ?? [])]),
  ];
  manifest.optional_host_permissions = [];
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

export async function startBrowser({
  label,
  headless = true,
  port = 9400,
  profileDir = tempProfile(label),
  downloadDir,
  stateDir,
  reuse = false,
  extensionDir = extensionPath,
}) {
  mkdirSync(downloadDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const browser = await Browser.launch({
    extensionPath: extensionDir,
    profileDir,
    headless,
    port,
    downloadDir,
    extensions: false,
    env: { BDM_STATE_DIR: stateDir },
  });
  await browser.connection.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: downloadDir,
    eventsEnabled: true,
  });
  // A CDP-loaded unpacked extension lasts for one browser session, so every
  // launch loads it again. Chrome keeps the same id for the same profile and
  // path, which is what keeps the earlier native-host registration valid.
  const previous = reuse && existsSync(join(profileDir, 'bdm-extension-id.txt'))
    ? readFileSync(join(profileDir, 'bdm-extension-id.txt'), 'utf8').trim()
    : null;
  const extensionId = await browser.loadUnpacked(extensionDir);
  writeFileSync(join(profileDir, 'bdm-extension-id.txt'), extensionId);
  return { browser, extensionId, previousExtensionId: previous, profileDir, downloadDir, stateDir };
}

/** Opens the dashboard and waits until its first snapshot rendered. */
export async function openDashboard(browser, extensionId) {
  const page = await browser.openExtensionPage(extensionId, 'ui/dashboard.html');
  await page.session.waitFor(`document.getElementById('rows') !== null`, { label: 'dashboard DOM' });
  return page;
}

/** Connects the engine and confines test downloads to the temporary profile. */
export async function configureDownloadDirectory(browser, extensionId, directory) {
  const page = await openDashboard(browser, extensionId);
  await page.session.evaluate(
    `chrome.runtime.sendMessage({ type: 'engine.connect' })`,
    { userGesture: true },
  );
  await waitForStatus(page, 'connected', 30_000);
  const result = await page.session.evaluate(
    `chrome.runtime.sendMessage({ type: 'settings.save', settings: { downloadDir: ${JSON.stringify(directory)} } })`,
  );
  if (result?.settings?.downloadDir !== directory) {
    throw new Error(`could not set temporary engine download directory (${result?.settings?.downloadDir})`);
  }
  return page;
}

/** A real trusted mouse click at the element's centre. */
export async function click(page, selector) {
  const box = await page.session.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return null;
    node.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  if (!box) throw new Error(`no element for ${selector}`);
  await page.session.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: box.x,
    y: box.y,
    button: 'none',
  });
  await page.session.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: box.x,
    y: box.y,
    button: 'left',
    clickCount: 1,
  });
  await page.session.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: box.x,
    y: box.y,
    button: 'left',
    clickCount: 1,
  });
  await sleep(120);
}

/** Fills an input and fires the events the dashboard form listens to. */
export async function fill(page, selector, value) {
  await page.session.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) throw new Error('missing ${selector}');
    node.focus();
    node.value = ${JSON.stringify(value)};
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

export async function snapshot(page) {
  return page.session.evaluate(
    `chrome.runtime.sendMessage({ type: 'state.status' }).then((reply) => reply)`,
  );
}

export async function engineStatus(page) {
  const state = await snapshot(page);
  return state?.status ?? 'unknown';
}

export async function waitForStatus(page, status, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await engineStatus(page);
    if (last === status) return last;
    await sleep(300);
  }
  throw new Error(`engine never reached ${status} (last: ${last})`);
}

/**
 * Polls the extension's own snapshot until `predicate` matches a job.
 * The dashboard's state comes from the service worker, which is the same
 * source the rendered table uses.
 */
export async function waitForJob(page, predicate, { timeoutMs = 120_000, label = 'job' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const state = await snapshot(page);
    const jobs = state?.jobs ?? [];
    for (const candidate of jobs) {
      if (predicate(candidate)) return candidate;
    }
    last = jobs.map((entry) => `${entry.filename}:${entry.state}`).join(', ') || 'no jobs';
    await sleep(400);
  }
  throw new Error(`timeout waiting for ${label} (last: ${last})`);
}

export async function screenshot(page, name, { resize = true } = {}) {
  ensureEvidenceDir();
  const file = join(evidenceDir, name);
  await page.session.send('Page.bringToFront').catch(() => {});
  if (resize) await browser_resize(page);
  // A metrics override re-creates the viewport; let the page paint the
  // reflowed layers (a fixed drawer can otherwise be missing from the frame)
  // before the frame is captured.
  await page.session
    .evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    .catch(() => {});
  // A metrics override rebuilds the layer tree, and the frame captured right
  // after it can still belong to the old tree: in RTL the fixed settings
  // drawer and its scrim then vanish from the picture while staying in the
  // DOM. One discarded frame settles the new tree before the real capture.
  await page.session
    .send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    .catch(() => {});
  await page.session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }).then(
    async ({ data }) => {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(file, Buffer.from(data, 'base64'));
    },
  );
  return file;
}

/** The dashboard is designed for a desktop panel; a fixed viewport keeps shots comparable. */
export async function browser_resize(page) {
  await page.session
    .send('Emulation.setDeviceMetricsOverride', {
      width: 1400,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    })
    .catch(() => {});
}

export async function browserDownloads(page) {
  return page.session.evaluate(
    `chrome.downloads.search({}).then((items) => items.map((item) => ({
      id: item.id, filename: item.filename, state: item.state, paused: item.paused,
      bytesReceived: item.bytesReceived, totalBytes: item.totalBytes, error: item.error ?? null,
      url: item.url, danger: item.danger ?? null, byExtensionId: item.byExtensionId ?? null,
    })))`,
  );
}

/** Loads the fixture server and returns its ports and base URLs. */
export async function startFixture() {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [join(root, 'fixtures', 'server.js'), '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const info = await new Promise((resolveInfo, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('fixture server did not start')), 15_000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const line = buffer.split('\n')[0];
      if (line && line.trim().startsWith('{')) {
        clearTimeout(timer);
        resolveInfo(JSON.parse(line));
      }
    });
    child.on('exit', (code) => reject(new Error(`fixture exited early (${code})`)));
  });
  return {
    info,
    base: info.base,
    crossBase: info.crossBase,
    stop: async () => {
      child.kill();
      await sleep(200);
    },
  };
}

/** Runs `curl` as an independent HTTP client for a byte-for-byte baseline. */
export function curlDownload(url, target, extra = []) {
  mkdirSync(dirname(target), { recursive: true });
  execFileSync('curl', ['-sS', '-L', '--max-time', '180', '-o', target, ...extra, url], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  return target;
}

export function cleanup(dir) {
  removeDir(dir);
}

export { sleep };

export function report(results, name) {
  const passed = results.filter((entry) => entry.ok).length;
  console.log(`\n${name}: ${passed}/${results.length} checks passed`);
  for (const entry of results) {
    console.log(`  ${entry.ok ? 'PASS' : 'FAIL'}  ${entry.label}${entry.detail ? ` — ${entry.detail}` : ''}`);
  }
  const file = join(evidenceDir, `${name}.json`);
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), results }, null, 2)}\n`);
  return passed === results.length;
}

export function check(results, label, ok, detail = '') {
  results.push({ label, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  return Boolean(ok);
}
