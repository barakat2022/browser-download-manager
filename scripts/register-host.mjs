#!/usr/bin/env node
// Registers the native messaging host for the Chromium browsers (per user):
// Chrome, Edge, Brave and plain Chromium. Each browser reads a registry key
// under HKCU, and a host registered only for one browser is invisible to the
// others, so the default writes every key.
//
// Brave (verified empirically on Brave 1.100.62 / Chromium 158 with
// scripts/browser/diag-native.mjs) resolves the host through the *Chromium*
// key first (`HKCU\Software\Chromium\NativeMessagingHosts`), falls back to
// the Chrome key only when the Chromium key is absent, and never reads its
// own BraveSoftware key. A stale Chromium key whose manifest file is missing
// therefore breaks Brave even when the Brave and Chrome keys are correct,
// which is why `--browser brave` below also writes the Chromium and Chrome
// keys. All keys share one manifest file named `com.bdm.host.json`; each
// browser reads it through whichever of its keys this script wrote.
//
// The user runs this after building the engine and loading the unpacked
// extension. It writes the host manifest and the registry keys.
//
//   node scripts/register-host.mjs --extension-id <id> [--browser all|brave|chrome|edge|chromium]
//   node scripts/register-host.mjs --browser brave --unregister
//
// No administrator rights are needed: everything is written under HKCU.

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argv } from 'node:process';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const HOST_NAME = 'com.bdm.host';

function arg(name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback;
}

const extensionId = arg('--extension-id');
const unregister = argv.includes('--unregister');
const hostExe = resolve(root, 'native', 'target', 'release', 'bdm-host.exe');
const targetBrowser = arg('--browser', 'all').toLowerCase();

if (!unregister && !/^[a-p]{32}$/.test(extensionId ?? '')) {
  console.error('A Chrome extension id (32 characters a-p) is required: --extension-id <id>');
  process.exit(2);
}

const registryByBrowser = {
  chrome: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  edge: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
  brave: `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
  chromium: `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`,
};
const supportedBrowsers = Object.keys(registryByBrowser);
if (targetBrowser !== 'all' && !supportedBrowsers.includes(targetBrowser)) {
  console.error(`Unsupported browser "${targetBrowser}". Choose: ${supportedBrowsers.join(', ')} or all.`);
  process.exit(2);
}

// Brave resolves hosts via the Chromium key (then Chrome), never its own
// key, so registering Brave must include those two keys as well.
const keysByTarget = {
  chrome: ['chrome'],
  chromium: ['chromium'],
  edge: ['edge'],
  brave: ['brave', 'chromium', 'chrome'],
};
const selectedBrowsers =
  targetBrowser === 'all' ? supportedBrowsers : keysByTarget[targetBrowser];
const registryKeys = selectedBrowsers.map((browser) => registryByBrowser[browser]);
const targetDir = join(root, 'native', 'target');
// Every key points at the same shared manifest. (An earlier version wrote
// per-browser files such as `com.bdm.host.brave.json`; every browser reads
// the shared name, so it now writes only this file.)
const manifestPath = join(targetDir, `${HOST_NAME}.json`);

function reg(args) {
  execFileSync('reg', args, { stdio: 'inherit' });
}

if (unregister) {
  for (const key of registryKeys) {
    try {
      reg(['delete', key, '/f']);
    } catch {
      // Already absent.
    }
  }
  // Only a full unregister removes the shared manifest; removing it for one
  // browser would strand the registrations of the others.
  if (targetBrowser === 'all') {
    const manifests = [
      manifestPath,
      ...supportedBrowsers.map((browser) => join(targetDir, `${HOST_NAME}.${browser}.json`)),
    ];
    for (const path of manifests) {
      if (existsSync(path)) rmSync(path);
    }
  }
  console.log(`native host unregistered for ${targetBrowser}`);
  process.exit(0);
}

if (!existsSync(hostExe)) {
  console.error(`build the host first: ${hostExe} is missing (cargo build --release -p bdm-host)`);
  process.exit(2);
}

mkdirSync(dirname(manifestPath), { recursive: true });
const manifest = {
  name: HOST_NAME,
  description: 'Browser Download Manager native host',
  path: hostExe,
  type: 'stdio',
  // Exactly one extension origin: never a wildcard (PRD 9.1, 16).
  allowed_origins: [`chrome-extension://${extensionId}/`],
};
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

for (const key of registryKeys) {
  reg(['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f']);
}

console.log(`registered ${HOST_NAME} for chrome-extension://${extensionId}/ (${selectedBrowsers.join(', ')})`);
console.log(`host: ${hostExe}`);
console.log(`manifest: ${manifestPath}`);
