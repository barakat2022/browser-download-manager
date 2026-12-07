// Native Messaging bridge (PRD 9.3, 4.4).
//
// One long-lived port while the engine is connected. Every incoming message
// is validated; every outgoing message is versioned. A disconnect never
// deletes jobs: it only marks the engine as unavailable and reconnects with
// bounded backoff.

import { isReasonCode, type ReasonCode } from '../shared/codes.js';
import {
  envelope,
  NATIVE_HOST_NAME,
  parseEnvelope,
  PROTOCOL_VERSION,
  type Envelope,
  type MessageType,
} from '../shared/protocol.js';

export type EngineStatus =
  | 'checking'
  | 'connected'
  | 'notInstalled'
  | 'disconnected'
  | 'versionMismatch';

interface Pending {
  resolve: (envelope: Envelope) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Host errors are mapped to reason codes; text is never shown raw. */
export interface EngineError {
  code: ReasonCode;
  message: string;
}

const REQUEST_TIMEOUT_MS = 20_000;
const RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000];

export class NativeBridge {
  private port: chrome.runtime.Port | null = null;
  private pending = new Map<number, Pending>();
  private nextRequestId = 1;
  private status: EngineStatus = 'checking';
  private statusListeners = new Set<(status: EngineStatus) => void>();
  private eventListeners = new Set<(envelope: Envelope) => void>();
  private connecting: Promise<EngineStatus> | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** Reported by the host in `hello`; shown in the dashboard header. */
  private version: string | null = null;

  onStatus(listener: (status: EngineStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  onEvent(listener: (envelope: Envelope) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  currentStatus(): EngineStatus {
    return this.status;
  }

  engineVersion(): string | null {
    return this.version;
  }

  isConnected(): boolean {
    return this.status === 'connected';
  }

  private setStatus(status: EngineStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }

  /** Connects once; concurrent callers share the same attempt. */
  async connect(): Promise<EngineStatus> {
    if (this.stopped) return this.status;
    if (this.isConnected()) return 'connected';
    if (this.connecting) return this.connecting;
    this.connecting = this.openPort().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /**
   * Waits (bounded) for the connection state to settle instead of sampling
   * it once. The service worker is usually asleep and wakes up *for* the
   * download event itself, so at that moment the hello handshake started at
   * startup is still in flight: an instant `isConnected()` check loses that
   * race and hands a perfectly capturable download back to the browser.
   */
  async whenConnected(timeoutMs = 3_000): Promise<boolean> {
    if (this.isConnected()) return true;
    if (this.status === 'versionMismatch') return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([
        this.connect().then(
          (status) => status === 'connected',
          () => false,
        ),
        timedOut,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async openPort(): Promise<EngineStatus> {
    this.setStatus('checking');
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    } catch {
      // connectNative throws when no host manifest is registered.
      this.setStatus('notInstalled');
      return 'notInstalled';
    }

    this.port = port;
    port.onMessage.addListener((raw) => this.handleMessage(raw));
    port.onDisconnect.addListener(() => {
      // Chrome only exposes lastError while the disconnect listener is running.
      // Reading it here is required; otherwise a missing host produces an
      // "Unchecked runtime.lastError" warning in the extension console.
      const disconnectError = chrome.runtime.lastError?.message ?? '';
      if (disconnectError) console.warn(`[bdm] native host disconnected: ${disconnectError}`);
      this.handleDisconnect(disconnectError);
    });

    try {
      const hello = await this.request('hello', { extVersion: chrome.runtime.getManifest().version });
      const payload = hello.payload as { protocolVersion?: number; engineVersion?: string } | undefined;
      if (!payload || payload.protocolVersion !== PROTOCOL_VERSION) {
        this.setStatus('versionMismatch');
        this.closePort();
        return 'versionMismatch';
      }
      this.version = typeof payload.engineVersion === 'string' ? payload.engineVersion : null;
      this.reconnectAttempt = 0;
      this.setStatus('connected');
      return 'connected';
    } catch {
      // A missing native host disconnects asynchronously (connectNative itself
      // does not throw). Keep the more useful status set by handleDisconnect.
      if (this.status !== 'notInstalled') this.setStatus('disconnected');
      this.closePort();
      return this.status === 'notInstalled' ? 'notInstalled' : 'disconnected';
    }
  }

  private closePort(): void {
    const port = this.port;
    this.port = null;
    if (!port) return;
    try {
      port.disconnect();
    } catch {
      // Already gone.
    }
  }

  private handleMessage(raw: unknown): void {
    const parsed = parseEnvelope(raw);
    if (!parsed) {
      // An invalid message is dropped: it cannot be trusted and it is not a
      // reply we can match to a request.
      return;
    }
    if (parsed.request_id > 0) {
      const pending = this.pending.get(parsed.request_id);
      if (pending) {
        this.pending.delete(parsed.request_id);
        clearTimeout(pending.timer);
        pending.resolve(parsed);
        return;
      }
    }
    if (parsed.type === 'event.progress' || parsed.type === 'event.state') {
      for (const listener of this.eventListeners) listener(parsed);
    }
  }

  private handleDisconnect(disconnectError: string): void {
    this.port = null;
    if (isMissingNativeHostError(disconnectError)) {
      this.setStatus('notInstalled');
    } else if (this.status !== 'versionMismatch') {
      this.setStatus('disconnected');
    }
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`engine disconnected before response ${id}`));
    }
    this.pending.clear();
    // A missing host manifest also surfaces as a disconnect right after
    // connect; report it as not installed only when it never answered.
    if (!this.stopped && this.status !== 'versionMismatch') this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 15_000;
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closePort();
  }

  /**
   * Sends one request and waits for the matching reply.
   *
   * A reply with type `error` is turned into a typed `EngineError` so callers
   * can act on the reason code (fallback, retry, ask the user).
   */
  async request<P = unknown>(
    type: MessageType,
    payload: P,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Envelope> {
    const port = this.port;
    if (!port) {
      throw makeEngineError('ENGINE_NOT_CONNECTED', 'the engine is not connected');
    }
    const requestId = this.nextRequestId++;
    const message = envelope(type, requestId, payload);
    const reply = new Promise<Envelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(makeEngineError('ENGINE_NOT_CONNECTED', 'the engine did not answer in time'));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
    });

    try {
      port.postMessage(message);
    } catch {
      const pending = this.pending.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
      }
      throw makeEngineError('ENGINE_NOT_CONNECTED', 'the engine connection was lost');
    }

    const response = await reply;
    if (response.type === 'error') {
      const detail = response.payload as { code?: unknown; message?: unknown } | undefined;
      const code = isReasonCode(detail?.code) ? detail.code : 'PROTOCOL_INVALID';
      const text = typeof detail?.message === 'string' ? detail.message : code;
      throw makeEngineError(code, text);
    }
    return response;
  }
}

/** Chrome reports a missing host through runtime.lastError on port disconnect. */
export function isMissingNativeHostError(message: string): boolean {
  return /specified native messaging host not found/i.test(message);
}

export function makeEngineError(code: ReasonCode, message: string): EngineError {
  return { code, message };
}

export function isEngineError(value: unknown): value is EngineError {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    isReasonCode((value as { code?: unknown }).code)
  );
}
