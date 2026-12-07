#!/usr/bin/env node
// Copies the static parts of the extension into `dist/`.
//
// `tsc` emits the compiled JavaScript into `dist/`; this script copies the
// manifest, the UI documents, the stylesheet and the locales, and rewrites
// the manifest paths so the unpacked extension in `dist/` is loadable as is.

import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, 'dist');

const files = [
  ['src/ui/popup.html', 'ui/popup.html'],
  ['src/ui/dashboard.html', 'ui/dashboard.html'],
  ['src/ui/styles.css', 'ui/styles.css'],
  ['locales/en.json', '_locales/en/messages.json'],
  ['locales/ar.json', '_locales/ar/messages.json'],
];

for (const [from, to] of files) {
  const target = join(dist, to);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(root, from), target);
}

// Tajawal is bundled, not fetched: the dashboard must look the same offline.
cpSync(join(root, 'src/ui/fonts'), join(dist, 'ui/fonts'), { recursive: true });

// The extension logo: manifest icons, the action icon and the dashboard art.
cpSync(join(root, 'src/ui/icons'), join(dist, 'ui/icons'), { recursive: true });

const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
manifest.background.service_worker = 'background/index.js';
manifest.action.default_popup = 'ui/popup.html';
manifest.options_ui.page = 'ui/dashboard.html';
writeFileSync(join(dist, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

// The build output is the extension; a stale test directory there would be
// loaded by the browser as harmless extra files, but removing it keeps the
// unpacked extension small.
rmSync(join(dist, 'test'), { recursive: true, force: true });

console.log('extension built into dist/');
