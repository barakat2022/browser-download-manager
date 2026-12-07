#!/usr/bin/env node
// Generates the extension icons from one deterministic drawing (no binary
// assets checked in by hand, no external tools): a rounded square with the
// dashboard's blue gradient and a white download arrow.
//
//   node scripts/make-icons.mjs
//
// Writes extension/src/ui/icons/icon{16,32,48,128}.png. `scripts/build.js`
// copies them into dist/ui/icons and the manifest points at them.

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, 'extension', 'src', 'ui', 'icons');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Signed distance to a rounded rectangle, in pixels. */
function roundedRectInside(px, py, x0, y0, x1, y1, radius) {
  const cx = Math.min(Math.max(px, x0 + radius), x1 - radius);
  const cy = Math.min(Math.max(py, y0 + radius), y1 - radius);
  const dx = px - cx;
  const dy = py - cy;
  return px >= x0 && px <= x1 && py >= y0 && py <= y1 && dx * dx + dy * dy <= radius * radius;
}

function triangleInside(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** One icon at `size` pixels, drawn supersampled and box-filtered. */
function drawIcon(size) {
  const scale = size <= 32 ? 8 : 4;
  const s = size * scale;
  const pixels = Buffer.alloc(size * size * 4);

  const gradientFrom = [0xab, 0xc6, 0xff];
  const gradientTo = [0x46, 0x69, 0xf5];
  const radius = 0.235 * s;
  const margin = 0.002 * s;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let alpha = 0;
      for (let sy = 0; sy < scale; sy += 1) {
        for (let sx = 0; sx < scale; sx += 1) {
          const px = x * scale + sx + 0.5;
          const py = y * scale + sy + 0.5;
          if (!roundedRectInside(px, py, margin, margin, s - margin, s - margin, radius)) continue;
          const t = Math.min(1, Math.max(0, (px / s) * 0.45 + (py / s) * 0.55));
          let pr = lerp(gradientFrom[0], gradientTo[0], t);
          let pg = lerp(gradientFrom[1], gradientTo[1], t);
          let pb = lerp(gradientFrom[2], gradientTo[2], t);
          // White download arrow: stem, head and tray.
          const stem = roundedRectInside(px, py, 0.442 * s, 0.225 * s, 0.558 * s, 0.53 * s, 0.028 * s);
          const head = triangleInside(px, py, 0.315 * s, 0.475 * s, 0.685 * s, 0.475 * s, 0.5 * s, 0.705 * s);
          const tray = roundedRectInside(px, py, 0.29 * s, 0.775 * s, 0.71 * s, 0.85 * s, 0.0375 * s);
          if (stem || head || tray) {
            pr = 255;
            pg = 255;
            pb = 255;
          }
          r += pr;
          g += pg;
          b += pb;
          alpha += 255;
        }
      }
      const samples = scale * scale;
      const index = (y * size + x) * 4;
      pixels[index] = Math.round(r / samples);
      pixels[index + 1] = Math.round(g / samples);
      pixels[index + 2] = Math.round(b / samples);
      pixels[index + 3] = Math.round(alpha / samples);
    }
  }
  return encodePng(size, size, pixels);
}

mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const file = join(outDir, `icon${size}.png`);
  writeFileSync(file, drawIcon(size));
  console.log(`wrote ${file}`);
}
