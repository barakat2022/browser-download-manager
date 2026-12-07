import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { isMissingNativeHostError, NativeBridge } from '../background/native.js';

class FakePort implements chrome.runtime.Port {
  name = '';
  private disconnectListeners: ((port: chrome.runtime.Port) => void)[] = [];
  private messageListeners: ((message: unknown) => void)[] = [];

  onMessage = {
    addListener: (listener: (message: unknown) => void) => {
      this.messageListeners.push(listener);
    },
  };

  onDisconnect = {
    addListener: (listener: (port: chrome.runtime.Port) => void) => {
      this.disconnectListeners.push(listener);
    },
  };

  postMessage(message: unknown): void {
    const request = message as { type?: unknown; request_id?: unknown } | null;
    if (request?.type === 'hello' && typeof request.request_id === 'number') {
      const requestId = request.request_id;
      queueMicrotask(() => {
        const reply = {
          protocol_version: 1,
          request_id: requestId,
          type: 'hello',
          payload: { protocolVersion: 1, engineVersion: '0.1.0' },
        };
        for (const listener of this.messageListeners) listener(reply);
      });
    }
  }

  disconnect(): void {}

  emitDisconnect(): void {
    for (const listener of this.disconnectListeners) listener(this);
  }
}

interface FakeChrome {
  port: FakePort;
  setRuntimeError(message: string | undefined): void;
  restore(): void;
}

function installFakeChrome(port: FakePort): FakeChrome {
  let runtimeError: { message?: string } | undefined;
  const chromeMock = {
    runtime: {
      connectNative: () => port,
      getManifest: () => ({ version: '0.1.0' }),
      get lastError() {
        return runtimeError;
      },
    },
  } as unknown as typeof chrome;
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: chromeMock });
  return {
    port,
    setRuntimeError(message) {
      runtimeError = message === undefined ? undefined : { message };
    },
    restore() {
      if (previousChrome) Object.defineProperty(globalThis, 'chrome', previousChrome);
      else Reflect.deleteProperty(globalThis, 'chrome');
    },
  };
}

test('missing native-host errors are recognized without matching unrelated disconnects', () => {
  assert.equal(isMissingNativeHostError('Specified native messaging host not found.'), true);
  assert.equal(isMissingNativeHostError('specified native messaging host not found'), true);
  assert.equal(isMissingNativeHostError('Native host has exited.'), false);
});

test('native bridge reads runtime.lastError and reports a missing host as not installed', async () => {
  const port = new FakePort();
  let runtimeError: { message?: string } | undefined;
  let lastErrorWasRead = false;
  const chromeMock = {
    runtime: {
      connectNative: () => port,
      getManifest: () => ({ version: '0.1.0' }),
      get lastError() {
        lastErrorWasRead = true;
        return runtimeError;
      },
    },
  } as unknown as typeof chrome;
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: chromeMock });

  const bridge = new NativeBridge();
  try {
    const connection = bridge.connect();
    runtimeError = { message: 'Specified native messaging host not found.' };
    port.emitDisconnect();
    runtimeError = undefined;

    assert.equal(await connection, 'notInstalled');
    assert.equal(bridge.currentStatus(), 'notInstalled');
    assert.equal(lastErrorWasRead, true);
  } finally {
    bridge.stop();
    if (previousChrome) Object.defineProperty(globalThis, 'chrome', previousChrome);
    else Reflect.deleteProperty(globalThis, 'chrome');
  }
});

test('whenConnected joins the in-flight handshake instead of sampling checking', async () => {
  const fake = installFakeChrome(new FakePort());
  const bridge = new NativeBridge();
  try {
    // At call time the bridge is still 'checking' (no hello reply yet): a
    // one-shot isConnected() sample would be false, but waiting must win.
    assert.equal(bridge.currentStatus(), 'checking');
    assert.equal(await bridge.whenConnected(2_000), true);
    assert.equal(bridge.currentStatus(), 'connected');
    // Once connected, later calls return immediately.
    assert.equal(await bridge.whenConnected(2_000), true);
  } finally {
    bridge.stop();
    fake.restore();
  }
});

test('whenConnected resolves false when the host is missing', async () => {
  const fake = installFakeChrome(new FakePort());
  const bridge = new NativeBridge();
  try {
    const waiting = bridge.whenConnected(2_000);
    fake.setRuntimeError('Specified native messaging host not found.');
    fake.port.emitDisconnect();
    fake.setRuntimeError(undefined);
    assert.equal(await waiting, false);
    assert.equal(bridge.currentStatus(), 'notInstalled');
  } finally {
    bridge.stop();
    fake.restore();
  }
});
