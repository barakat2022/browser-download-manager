// Minimal Chrome DevTools Protocol client plus a launcher for an isolated
// browser profile. No third-party dependency: Node's global WebSocket talks to
// the browser's remote-debugging endpoint.
//
// Everything this module does is scoped to a temporary profile directory, so a
// test never touches the user's real browser profile or download folder.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const CHROME_PATH =
  process.env.BDM_CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

/** One WebSocket to the browser endpoint; supports flattened sessions. */
export class Connection {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #listeners = new Map();
  #closed = false;

  static async open(url) {
    const connection = new Connection();
    await connection.#connect(url);
    return connection;
  }

  #connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const fail = (error) => reject(error instanceof Error ? error : new Error(String(error)));
      ws.onopen = () => resolve();
      ws.onerror = () => fail(new Error(`cannot open ${url}`));
      ws.onclose = () => {
        this.#closed = true;
        for (const pending of this.#pending.values()) {
          pending.reject(new Error('the browser connection closed'));
        }
        this.#pending.clear();
      };
      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
        } catch {
          return;
        }
        if (typeof message.id === 'number') {
          const pending = this.#pending.get(message.id);
          if (!pending) return;
          this.#pending.delete(message.id);
          if (message.error) pending.reject(new Error(`${message.error.message} (${message.error.code})`));
          else pending.resolve(message.result);
          return;
        }
        const listeners = this.#listeners.get(message.method);
        if (!listeners) return;
        for (const listener of listeners) {
          try {
            listener(message.params ?? {}, message.sessionId);
          } catch {
            // A listener never breaks the protocol stream.
          }
        }
      };
      this.#ws = ws;
    });
  }

  get closed() {
    return this.#closed;
  }

  send(method, params = {}, sessionId) {
    if (this.#closed) return Promise.reject(new Error(`browser connection is closed (${method})`));
    const id = this.#nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        this.#ws.send(JSON.stringify(payload));
      } catch (error) {
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  on(method, listener) {
    const list = this.#listeners.get(method) ?? [];
    list.push(listener);
    this.#listeners.set(method, list);
    return () => {
      const current = this.#listeners.get(method) ?? [];
      this.#listeners.set(
        method,
        current.filter((entry) => entry !== listener),
      );
    };
  }

  close() {
    try {
      this.#ws?.close();
    } catch {
      // Already closed.
    }
  }
}

/** A page or worker target with its own CDP session. */
export class Session {
  constructor(connection, sessionId, targetId, info = {}) {
    this.connection = connection;
    this.sessionId = sessionId;
    this.targetId = targetId;
    this.info = info;
  }

  send(method, params = {}) {
    return this.connection.send(method, params, this.sessionId);
  }

  /**
   * Evaluates an expression in this target. `userGesture` makes the call count
   * as user activation, which gesture-gated extension APIs require.
   */
  async evaluate(expression, { awaitPromise = true, userGesture = false, timeoutMs = 30_000 } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      userGesture,
      returnByValue: true,
      allowUnsafeEvalBlockedByCSP: true,
      timeout: timeoutMs,
    });
    if (result.exceptionDetails) {
      const text =
        result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        'evaluation failed';
      throw new Error(text);
    }
    return result.result?.value;
  }

  async waitFor(expression, { timeoutMs = 20_000, intervalMs = 200, label = expression } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await this.evaluate(expression);
        if (last) return last;
      } catch (error) {
        last = error.message;
      }
      await sleep(intervalMs);
    }
    throw new Error(`timeout waiting for ${label} (last: ${JSON.stringify(last)})`);
  }
}

async function fetchJson(url, attempts = 60) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch {
      // The browser is still starting.
    }
    await sleep(250);
  }
  throw new Error(`the browser never answered ${url}`);
}

/** The unpacked extension's id: sha256 of the lowercased path, hex → a..p. */
export function extensionIdForPath(path) {
  const normalized = path.toLowerCase().replace(/\//g, '\\');
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 32);
  return [...digest].map((character) => String.fromCharCode(97 + Number.parseInt(character, 16))).join('');
}

/**
 * Reads the extension ids Chrome actually installed in this profile. The
 * profile's Preferences file is authoritative and does not need the extension
 * to be running.
 */
export function installedExtensions(profileDir) {
  for (const name of ['Default/Preferences', 'Default/Secure Preferences']) {
    const file = join(profileDir, name);
    if (!existsSync(file)) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const settings = parsed?.extensions?.settings;
    if (!settings || typeof settings !== 'object') continue;
    const found = [];
    for (const [id, value] of Object.entries(settings)) {
      if (typeof value === 'object' && value && typeof value.path === 'string' && value.path) {
        found.push({
          id,
          path: value.path,
          manifest: value.manifest ?? null,
          location: value.location ?? null,
        });
      }
    }
    if (found.length > 0) return found;
  }
  return [];
}

export class Browser {
  constructor(process, connection, options) {
    this.process = process;
    this.connection = connection;
    this.options = options;
    this.sessions = new Map();
  }

  static async launch({
    extensionPath,
    profileDir,
    port = 9222,
    headless = true,
    downloadDir,
    extraArgs = [],
    extensions = true,
    env = {},
  }) {
    if (existsSync(profileDir) && !existsSync(join(profileDir, 'Local State'))) {
      // A half-created profile from an interrupted run is fine to reuse.
    }
    mkdirSync(profileDir, { recursive: true });
    const args = [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`,
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      // Chrome 137+ ignores --load-extension unless this feature is disabled.
      '--disable-features=DisableLoadExtensionCommandLineSwitch,Translate,OptimizationHints',
      '--enable-unsafe-extension-debugging',
      '--enable-logging=stderr',
      '--v=0',
    ];
    if (headless) args.push('--headless=new', '--hide-scrollbars', '--window-size=1400,1000');
    if (extensions) args.push(`--load-extension=${extensionPath}`, `--disable-extensions-except=${extensionPath}`);
    if (downloadDir) args.push(`--download-directory=${downloadDir}`);
    args.push(...extraArgs, 'about:blank');

    const child = spawn(CHROME_PATH, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    const log = [];
    child.stdout?.on('data', (chunk) => log.push(chunk.toString()));
    child.stderr?.on('data', (chunk) => log.push(chunk.toString()));

    const version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
    const connection = await Connection.open(version.webSocketDebuggerUrl);
    const browser = new Browser(child, connection, { extensionPath, profileDir, port, log });
    await connection.send('Target.setDiscoverTargets', { discover: true });
    return browser;
  }

  targets() {
    return this.connection.send('Target.getTargets').then((result) => result.targetInfos);
  }

  /**
   * Loads the unpacked extension through the DevTools `Extensions` domain.
   * Chrome 137+ ignores `--load-extension`, so this is the supported path.
   * Returns the id Chrome assigned to this copy of the extension.
   */
  async loadUnpacked(extensionPath) {
    const { id } = await this.connection.send('Extensions.loadUnpacked', { path: extensionPath });
    return id;
  }

  async attach(targetId) {
    const { sessionId } = await this.connection.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    const info = (await this.targets()).find((target) => target.targetId === targetId);
    const session = new Session(this.connection, sessionId, targetId, info);
    this.sessions.set(sessionId, session);
    return session;
  }

  async newPage(url = 'about:blank') {
    const { targetId } = await this.connection.send('Target.createTarget', { url });
    const session = await this.attach(targetId);
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    return session;
  }

  async close() {
    try {
      await this.connection.send('Browser.close');
    } catch {
      // Might already be gone.
    }
    this.connection.close();
    await new Promise((resolve) => {
      if (this.process.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        try {
          this.process.kill();
        } catch {
          // Ignore.
        }
        resolve();
      }, 5_000);
      this.process.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Waits for the extension's service worker target to exist. */
  async waitForServiceWorker(extensionId, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const targets = await this.targets();
      const match = targets.find(
        (target) =>
          target.type === 'service_worker' &&
          target.url.startsWith(`chrome-extension://${extensionId}/`),
      );
      if (match) return match;
      await sleep(250);
    }
    return null;
  }

  /** Opens an extension page and waits until it is running. */
  async openExtensionPage(extensionId, path) {
    const url = `chrome-extension://${extensionId}/${path}`;
    const session = await this.newPage(url);
    const title = await session.waitFor('document.title', { label: `page ${path}` });
    return { session, url, title, targetId: session.targetId };
  }

  async screenshot(session, file) {
    const { data } = await session.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  }
}

export function tempProfile(name) {
  const dir = join(tmpdir(), `bdm-chrome-${name}-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // A locked file in a temp profile is not a test failure.
  }
}

export { sleep };
