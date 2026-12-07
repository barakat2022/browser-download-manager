// Native Messaging envelope and payload types (PRD 9.3).
//
// Every message from the host is untrusted: it is size-checked, version
// checked and type checked before any field is used.

import type { ReasonCode } from './codes.js';

export const PROTOCOL_VERSION = 1;
export const NATIVE_HOST_NAME = 'com.bdm.host';
/** Host-to-browser messages stay below 1 MiB; this is the conservative cap. */
export const MAX_MESSAGE_BYTES = 256 * 1024;

export type MessageType =
  | 'hello'
  | 'engine_status'
  | 'download.prepare'
  | 'download.commit'
  | 'download.pause'
  | 'download.resume'
  | 'download.cancel'
  | 'download.retry'
  | 'download.list'
  | 'download.remove'
  | 'file.open'
  | 'file.show'
  | 'settings.get'
  | 'settings.update'
  | 'event.progress'
  | 'event.state'
  | 'error';

export const MESSAGE_TYPES: readonly MessageType[] = [
  'hello',
  'engine_status',
  'download.prepare',
  'download.commit',
  'download.pause',
  'download.resume',
  'download.cancel',
  'download.retry',
  'download.list',
  'download.remove',
  'file.open',
  'file.show',
  'settings.get',
  'settings.update',
  'event.progress',
  'event.state',
  'error',
];

export interface Envelope<P = unknown> {
  protocol_version: number;
  request_id: number;
  type: MessageType;
  payload: P;
}

export interface CookieGrant {
  origin: string;
  pairs: [string, string][];
}

export interface PreparePayload {
  url: string;
  handoffKey?: string;
  mode: 'automatic' | 'manual';
  unverifiedMethod?: boolean;
  filename?: string;
  destinationDir?: string;
  allowPrivateManual?: boolean;
  cookies?: CookieGrant;
}

export interface JobSummary {
  jobId: string;
  filename: string;
  destinationPath: string;
  size: number | null;
  mimeType: string | null;
  origin: string;
  state: string;
  bytesCommitted: number;
  rangeSupported: boolean;
  validatorKind: string;
  connections: number;
  resumable: boolean;
  retryCount: number;
  lastErrorCode: ReasonCode | null;
  sha256: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface ProgressEvent {
  jobId: string;
  state: string;
  bytes: number;
  total: number | null;
  speedBps: number;
  connections: number;
  reason: ReasonCode | null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates an envelope from the host. Returns `null` for anything that is
 * oversized, malformed, a different protocol version or an unknown type.
 */
export function parseEnvelope(raw: unknown): Envelope | null {
  if (!isRecord(raw)) return null;
  const { protocol_version: version, request_id: requestId, type, payload } = raw;
  if (version !== PROTOCOL_VERSION) return null;
  if (typeof requestId !== 'number' || !Number.isFinite(requestId)) return null;
  if (typeof type !== 'string' || !(MESSAGE_TYPES as readonly string[]).includes(type)) {
    return null;
  }
  let size = 0;
  try {
    size = JSON.stringify(raw).length;
  } catch {
    return null;
  }
  if (size > MAX_MESSAGE_BYTES) return null;
  return { protocol_version: version, request_id: requestId, type: type as MessageType, payload };
}

export function envelope<P>(type: MessageType, requestId: number, payload: P): Envelope<P> {
  return { protocol_version: PROTOCOL_VERSION, request_id: requestId, type, payload };
}

/** Job states the dashboard knows how to label. */
export const JOB_STATES = [
  'prepared',
  'queued',
  'downloading',
  'paused',
  'waiting_network',
  'retrying',
  'finalizing',
  'completed',
  'failed',
  'cancelled',
] as const;

export type JobState = (typeof JOB_STATES)[number];

export function isJobState(value: unknown): value is JobState {
  return typeof value === 'string' && (JOB_STATES as readonly string[]).includes(value);
}

export function isJobSummary(value: unknown): value is JobSummary {
  if (!isRecord(value)) return false;
  return (
    typeof value.jobId === 'string' &&
    typeof value.filename === 'string' &&
    typeof value.destinationPath === 'string' &&
    typeof value.origin === 'string' &&
    typeof value.state === 'string'
  );
}
