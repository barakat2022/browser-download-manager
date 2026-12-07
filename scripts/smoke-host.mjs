#!/usr/bin/env node
// Drives the built native host over the Native Messaging protocol exactly as
// the browser would: 4-byte native-endian length prefix, then UTF-8 JSON.
// Usage: node scripts/smoke-host.mjs
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

const root = path.resolve(import.meta.dirname, '..');
const hostExe = path.join(root, 'native', 'target', 'release', 'bdm-host.exe');
const fixtureEntry = path.join(root, 'fixtures', 'server.js');

function fail(message) {
  console.error(`FAIL ${message}`);
  process.exitCode = 1;
}

function frame(text) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

class Peer {
  constructor(child, label) {
    this.label = label;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.waiter = null;
    child.stdout.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
  }

  drain() {
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (this.buffer.length < 4 + length) return;
      const text = this.buffer.subarray(4, 4 + length).toString('utf8');
      this.buffer = this.buffer.subarray(4 + length);
      if (this.waiter) {
        const resolve = this.waiter;
        this.waiter = null;
        resolve(text);
      } else {
        this.pending.push(text);
      }
    }
  }

  read(timeoutMs = 15000) {
    if (this.pending.length > 0) return Promise.resolve(this.pending.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error(`${this.label}: no frame within ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiter = (text) => {
        clearTimeout(timer);
        resolve(text);
      };
    });
  }
}

async function main() {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'bdm-smoke-'));
  const downloadDir = await mkdtemp(path.join(tmpdir(), 'bdm-out-'));
  const fixture = spawn(process.execPath, [fixtureEntry, '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // The fixture prints a single JSON line (not a protocol frame).
  const lines = readline.createInterface({ input: fixture.stdout });
  const banner = JSON.parse(await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('fixture: no banner within 10s')), 10000);
    lines.once('line', (line) => {
      clearTimeout(timer);
      resolve(line);
    });
  }));
  lines.close();
  console.log(`fixture listening on ${banner.base}`);

  const host = spawn(hostExe, [], {
    env: { ...process.env, BDM_STATE_DIR: stateDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const peer = new Peer(host, 'host');
  let stderr = '';
  host.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  host.on('exit', (code, signal) => console.log(`host exited code=${code} signal=${signal}`));

  let requestId = 0;
  const call = async (type, payload = {}) => {
    requestId += 1;
    host.stdin.write(frame(JSON.stringify({ protocol_version: 1, request_id: requestId, type, payload })));
    // Progress and other events share the stream and carry no request id.
    for (;;) {
      const reply = JSON.parse(await peer.read());
      if (reply.request_id === requestId) return reply;
      console.log(`event ${reply.type} ${JSON.stringify(reply.payload).slice(0, 120)}`);
    }
  };

  try {
    const hello = await call('hello', { ext_version: '0.1.0' });
    console.log(`hello -> ${JSON.stringify(hello.payload)}`);
    if (hello.payload.protocolVersion !== 1) fail('protocol version must be 1');

    const status = await call('engine_status');
    console.log(`engine_status -> ${JSON.stringify(status.payload)}`);
    if (status.payload.engineVersion !== hello.payload.engineVersion) fail('engine versions disagree');

    const settings = await call('settings.get');
    if (!settings.payload.settings) fail('settings.get returned no settings');

    // A fresh profile refuses loopback addresses; the manual opt-in is what a
    // user grants in Settings before downloading from a private test server.
    const updated = await call('settings.update', {
      settings: { ...settings.payload.settings, allowPrivateNetworkManual: true },
    });
    if (updated.payload.settings.allowPrivateNetworkManual !== true) fail('settings.update was ignored');

    const early = await call('download.list');
    console.log(`download.list (empty) -> ${JSON.stringify(early.payload)}`);

    const prepared = await call('download.prepare', {
      url: `${banner.base}/range-etag/1048576`,
      mode: 'manual',
      filename: 'smoke.bin',
      destinationDir: downloadDir,
      allowPrivateManual: true,
      handoffKey: 'smoke-1',
    });
    console.log(`download.prepare -> ${JSON.stringify(prepared.payload)}`);
    if (prepared.payload.error) fail(`prepare failed: ${JSON.stringify(prepared.payload.error)}`);
    if (prepared.payload.size !== 1048576) fail('probe reported the wrong size');
    if (prepared.payload.rangeSupported !== true) fail('the fixture is range capable');

    await new Promise((resolve) => setTimeout(resolve, 300));
    const list = await call('download.list');
    if (list.payload.jobs.length !== 1) fail('the prepared job is not listed');

    const removed = await call('download.remove', { jobId: prepared.payload.jobId });
    if (removed.payload.error) fail(`remove failed: ${JSON.stringify(removed.payload.error)}`);

    const after = await call('download.list');
    if (after.payload.jobs.length !== 0) fail('the job was not removed');

    // A frame with no parseable envelope has no request id to answer, so the
    // host logs and drops it; the requirement is that it keeps serving.
    host.stdin.write(frame('{not json'));
    const alive = await call('hello', { ext_version: '0.1.0' });
    if (alive.payload.protocolVersion !== 1) fail('the host stopped answering after malformed input');

    console.log('smoke test passed');
  } catch (error) {
    fail(error.message);
    if (stderr.trim()) console.log(`host stderr:\n${stderr.trim()}`);
  } finally {
    host.stdin.end();
    host.kill();
    fixture.kill();
    if (stderr.trim()) console.log(`host stderr:\n${stderr.trim()}`);
    // Give the OS a moment to release the SQLite handles before cleanup.
    await new Promise((resolve) => setTimeout(resolve, 500));
    for (const dir of [stateDir, downloadDir]) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  }
}

main();
