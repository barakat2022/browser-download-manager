#!/usr/bin/env node
// Deterministic HTTP fixture server (PRD 14.1).
//
// No dependencies: `node fixtures/server.js --port 0` and read the first line
// of stdout, which is a JSON object with the control port, the redirect
// (cross-origin) port, and the base URL.
//
// Content is offset-addressable, so a byte range of the same path is always
// identical regardless of how it was requested:
//
//     byte(offset) = (offset * 31 + (offset >> 8) * 7 + 11) mod 251
//
// That makes range tests and SHA-256 comparisons exact.

'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}

const requestedPort = Number(argValue('--port', '0'));
const MIB = 1024 * 1024;

/** Parses a size parameter: bytes by default, with k/m suffixes. */
function sizeOf(param, fallbackBytes) {
  if (!param) return fallbackBytes;
  const match = /^(\d+(?:\.\d+)?)([kmb]?)$/i.exec(String(param));
  if (!match) return fallbackBytes;
  const value = Number(match[1]);
  const unit = (match[2] || 'b').toLowerCase();
  if (!Number.isFinite(value) || value <= 0) return fallbackBytes;
  return Math.round(unit === 'm' ? value * MIB : unit === 'k' ? value * 1024 : value);
}

/** Byte at an absolute offset; identical for every request. */
function byteAt(offset) {
  return (offset * 31 + (offset >> 8) * 7 + 11) % 251;
}

/** Streams `length` bytes of the deterministic content starting at `offset`. */
function writeContent(res, offset, length, onDone) {
  const CHUNK = 64 * 1024;
  let written = 0;
  let index = offset;
  function pump() {
    while (written < length) {
      const size = Math.min(CHUNK, length - written);
      const buffer = Buffer.allocUnsafe(size);
      for (let i = 0; i < size; i += 1) {
        buffer[i] = byteAt(index + i);
      }
      index += size;
      written += size;
      if (!res.write(buffer)) {
        res.once('drain', pump);
        return;
      }
    }
    res.end(onDone);
  }
  pump();
}

/** Expected SHA-256 of the deterministic content of `length` bytes. */
function expectedSha256(length) {
  const hash = crypto.createHash('sha256');
  const CHUNK = 64 * 1024;
  let offset = 0;
  while (offset < length) {
    const size = Math.min(CHUNK, length - offset);
    const buffer = Buffer.allocUnsafe(size);
    for (let i = 0; i < size; i += 1) {
      buffer[i] = byteAt(offset + i);
    }
    hash.update(buffer);
    offset += size;
  }
  return hash.digest('hex');
}

const stats = {
  requests: 0,
  byPath: Object.create(null),
  lastHeaders: Object.create(null),
  etagVersion: 1,
  totalOverride: null,
};

function record(path, req) {
  stats.requests += 1;
  stats.byPath[path] = (stats.byPath[path] || 0) + 1;
  stats.lastHeaders[path] = { ...req.headers };
}

function parseRange(header, total) {
  if (typeof header !== 'string') return null;
  const match = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] === '' ? total - 1 : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if (start > end || start >= total) return { unsatisfiable: true };
  return { start, end: Math.min(end, total - 1) };
}

function ifRangeMatches(ifRange, etag, lastModified) {
  if (!ifRange) return true;
  if (ifRange.trim() === etag) return true;
  if (lastModified && ifRange.trim() === lastModified) return true;
  return false;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const path = url.pathname;
  record(path, req);

  const parts = path.split('/').filter(Boolean);
  const kind = parts[0] || 'index';
  const param = parts[1] || '';
  const extra = parts[2] || '';

  const now = new Date();
  const lastModified = new Date(now.getTime() - 24 * 60 * 60 * 1000).toUTCString();

  function baseHeaders(etag, { withLength = true, length = 0 } = {}) {
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      Date: now.toUTCString(),
      'Last-Modified': lastModified,
    };
    if (etag) headers.ETag = etag;
    if (withLength) headers['Content-Length'] = String(length);
    return headers;
  }

  function respondRange(total, { etag = '"v1"', honorIfRange = true } = {}) {
    const range = parseRange(req.headers.range, total);
    if (!range) {
      res.writeHead(200, baseHeaders(etag, { length: total }));
      return writeContent(res, 0, total);
    }
    if (range.unsatisfiable) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    if (!ifRangeMatches(req.headers['if-range'], etag, lastModified) && honorIfRange) {
      // RFC 9110: a failed If-Range means the full representation is sent.
      res.writeHead(200, baseHeaders(etag, { length: total }));
      return writeContent(res, 0, total);
    }
    const length = range.end - range.start + 1;
    res.writeHead(206, {
      ...baseHeaders(etag, { length }),
      'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
    });
    return writeContent(res, range.start, length);
  }

  function json(res, body, status = 200) {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
  }

  switch (kind) {
    case 'index':
      return json(res, { ok: true, endpoints: Object.keys(stats.byPath) });

    case 'stats':
      return json(res, stats);

    case 'sha256': {
      const size = sizeOf(param);
      return json(res, { size, sha256: expectedSha256(size) });
    }

    // Correct range support with a strong ETag.
    case 'range-etag': {
      const total = sizeOf(param);
      return respondRange(total, { etag: `"v${stats.etagVersion}"` });
    }

    // Correct range support, no ETag; Last-Modified is a day old (strong).
    case 'range-lastmod': {
      const total = sizeOf(param);
      return respondRange(total, { etag: null });
    }

    // The server ignores Range and answers 200 with the full body.
    case 'no-range': {
      const total = sizeOf(param);
      res.writeHead(200, baseHeaders(null, { length: total }) );
      return writeContent(res, 0, total);
    }

    // A 206 whose Content-Range is off by one.
    case 'bad-content-range': {
      const total = sizeOf(param);
      const range = parseRange(req.headers.range, total);
      if (!range) {
        res.writeHead(200, baseHeaders(null, { length: total }));
        return writeContent(res, 0, total);
      }
      const length = range.end - range.start + 1;
      res.writeHead(206, {
        ...baseHeaders(null, { length }),
        'Content-Range': `bytes ${range.start}-${range.start + length}/${total}`,
      });
      return writeContent(res, range.start, length);
    }

    // The ETag changes between requests; a stale If-Range gets a 200.
    case 'changed-etag': {
      const total = sizeOf(param);
      if (req.headers['if-range']) {
        stats.etagVersion += 1;
      }
      return respondRange(total, { etag: `"v${stats.etagVersion}"`, honorIfRange: true });
    }

    // The total length changes between requests.
    case 'changed-size': {
      const total = sizeOf(param);
      const effective = req.headers['if-range'] ? total + 1 : total;
      return respondRange(effective, { etag: null });
    }

    // HEAD is rejected, but GET range requests work.
    case 'head-unsupported': {
      const total = sizeOf(param);
      if (req.method === 'HEAD') {
        res.writeHead(405, { Allow: 'GET' });
        return res.end();
      }
      return respondRange(total, { etag: null });
    }

    // Same-origin redirect.
    case 'redirect-same': {
      const total = sizeOf(param);
      res.writeHead(302, { Location: `/range-etag/${total}` });
      return res.end();
    }

    // Cross-origin redirect, used to prove cookies are not forwarded.
    case 'redirect-cross': {
      const total = sizeOf(param);
      res.writeHead(302, { Location: `http://127.0.0.1:${redirectPort}/cookie/${total}` });
      return res.end();
    }

    // Requires a session cookie on the exact origin.
    case 'cookie': {
      const total = sizeOf(param);
      const cookies = String(req.headers.cookie || '');
      if (!/(^|;\s*)session=ok(;|$)/.test(cookies)) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        return res.end('sign in required');
      }
      return respondRange(total, { etag: null });
    }

    // Explicit status endpoints: /status/404, /status/429/2 (Retry-After secs)
    case 'status': {
      const code = Number(param) || 500;
      const retryAfter = extra ? extra : null;
      const headers = { 'Content-Type': 'text/plain' };
      if (retryAfter && (code === 429 || code === 503)) {
        headers['Retry-After'] = String(retryAfter);
      }
      res.writeHead(code, headers);
      return res.end(`status ${code}`);
    }

    // Drops the connection after `extra` bytes of the body.
    case 'reset-after': {
      const total = sizeOf(param);
      const cut = Number(extra) || 1024;
      res.writeHead(200, baseHeaders(null, { length: total }));
      res.write(Buffer.alloc(cut, 7));
      return setTimeout(() => res.destroy(), 10);
    }

    // A 206 that dies after `extra` bytes, to test resume from checkpoints.
    case 'range-reset-after': {
      const total = sizeOf(param);
      const cut = Number(extra) || 1024;
      const range = parseRange(req.headers.range, total) || { start: 0, end: total - 1 };
      res.writeHead(206, {
        ...baseHeaders('"v1"', { length: range.end - range.start + 1 }),
        'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
      });
      const sent = Math.min(cut, range.end - range.start + 1);
      const chunk = Buffer.allocUnsafe(sent);
      for (let i = 0; i < sent; i += 1) chunk[i] = byteAt(range.start + i);
      res.write(chunk);
      return setTimeout(() => res.destroy(), 10);
    }

    // Per-connection throttle in bytes/second, to compare parallelism.
    case 'throttle': {
      const total = sizeOf(param);
      const bytesPerSecond = Number(extra) || 64 * 1024;
      res.writeHead(200, baseHeaders(null, { length: total }));
      const chunk = Math.max(1, Math.floor(bytesPerSecond / 10));
      const delay = 100;
      let offset = 0;
      const timer = setInterval(() => {
        if (offset >= total) {
          clearInterval(timer);
          return res.end();
        }
        const size = Math.min(chunk, total - offset);
        const buffer = Buffer.allocUnsafe(size);
        for (let i = 0; i < size; i += 1) buffer[i] = byteAt(offset + i);
        offset += size;
        res.write(buffer);
      }, delay);
      req.on('close', () => clearInterval(timer));
      return undefined;
    }

    // Delays the headers.
    case 'slow': {
      const total = sizeOf(param);
      const ms = Number(extra) || 200;
      return setTimeout(() => respondRange(total, { etag: null }), ms);
    }

    // No Content-Length: chunked response.
    case 'chunked': {
      const total = sizeOf(param);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' });
      return writeContent(res, 0, total);
    }

    // Unicode and hostile Content-Disposition filenames.
    case 'disposition': {
      const total = sizeOf(param);
      const filenames = [
        `attachment; filename="../../evil.bin"`,
        `attachment; filename="..\\..\\windows\\system32\\evil.bin"`,
        `attachment; filename*=UTF-8''%D9%85%D9%84%D9%81%20%D8%A7%D8%AE%D8%AA%D8%A8%D8%A7%D8%B1.zip`,
        `attachment; filename="CON.txt"`,
        `attachment; filename="a<b>c|d?e*f.txt"`,
        `attachment; filename="file.txt...  "`,
      ];
      const chosen = filenames[Number(extra) || 0] || filenames[0];
      res.writeHead(200, {
        ...baseHeaders(null, { length: total }),
        'Content-Disposition': chosen,
      });
      return writeContent(res, 0, total);
    }

    case 'empty': {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '0' });
      return res.end();
    }

    default:
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('unknown fixture endpoint');
  }
});

const redirectServer = http.createServer((req, res) => {
  // The cross-origin target only records what it received, so a test can
  // assert that no cookie and no Authorization header was forwarded.
  const url = new URL(req.url, 'http://127.0.0.1');
  record(`cross${url.pathname}`, req);
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] === 'echo') {
    const payload = JSON.stringify({ headers: req.headers, origin: 'cross' });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    return res.end(payload);
  }
  // Same session rule as the primary origin: a cookie granted for one origin
  // must not satisfy the other one.
  if (parts[0] === 'cookie') {
    const total = sizeOf(parts[1]);
    if (!/(^|;\s*)session=ok(;|$)/.test(String(req.headers.cookie || ''))) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      return res.end('sign in required');
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(total) });
    return writeContent(res, 0, total);
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  return res.end('cross-origin fixture');
});

let redirectPort = 0;

server.listen(requestedPort, '127.0.0.1', () => {
  redirectServer.listen(0, '127.0.0.1', () => {
    redirectPort = redirectServer.address().port;
    const info = {
      port: server.address().port,
      redirectPort,
      base: `http://127.0.0.1:${server.address().port}`,
      crossBase: `http://127.0.0.1:${redirectPort}`,
    };
    process.stdout.write(`${JSON.stringify(info)}\n`);
  });
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    redirectServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}

module.exports = { byteAt, expectedSha256 };
