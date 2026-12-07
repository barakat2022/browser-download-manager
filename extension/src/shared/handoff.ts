// Transactional handoff state machine (PRD section 8, EXT-004/005/007).
//
// The record is persisted *before* the browser item is touched again, so a
// service-worker suspension at any point can be reconciled from storage:
//
//   detected → pause_requested → paused → engine_accepted
//            → browser_cancelled → committed(managed)
//
// Every failure before `browser_cancelled` rolls back to the browser. A
// failure after it keeps the accepted job (`needsCommit`) so the job is never
// silently dropped.

import type { ReasonCode } from './codes.js';

export type HandoffPhase =
  | 'detected'
  | 'pause_requested'
  | 'paused'
  | 'engine_prepare'
  | 'engine_accepted'
  | 'browser_cancelled'
  | 'managed'
  | 'fallback'
  | 'discard_job';

export interface HandoffRecord {
  downloadId: number;
  url: string;
  origin: string;
  phase: HandoffPhase;
  createdAt: number;
  updatedAt: number;
  jobId?: string;
  reason?: ReasonCode;
}

export type HandoffEvent =
  | { type: 'pause_requested'; at: number }
  | { type: 'pause_failed'; at: number; reason: ReasonCode }
  | { type: 'paused'; at: number }
  | { type: 'preparing'; at: number }
  | { type: 'prepare_failed'; at: number; reason: ReasonCode }
  | { type: 'prepared'; at: number; jobId: string }
  | { type: 'browser_cancelled'; at: number }
  | { type: 'cancel_failed'; at: number }
  | { type: 'committed'; at: number }
  | { type: 'error'; at: number; reason: ReasonCode };

export const TERMINAL_PHASES: readonly HandoffPhase[] = [
  'managed',
  'fallback',
  'discard_job',
];

export function isTerminal(record: HandoffRecord): boolean {
  return TERMINAL_PHASES.includes(record.phase);
}

/** True when the engine holds a prepared or running job for this record. */
export function needsCommit(record: HandoffRecord): boolean {
  return record.phase === 'engine_accepted' || record.phase === 'browser_cancelled';
}

/** True when the browser item must be resumed because the handoff failed. */
export function needsBrowserResume(record: HandoffRecord): boolean {
  return record.phase === 'fallback';
}

export function startHandoff(
  input: { downloadId: number; url: string; origin: string },
  at: number,
): HandoffRecord {
  return {
    downloadId: input.downloadId,
    url: input.url,
    origin: input.origin,
    phase: 'detected',
    createdAt: at,
    updatedAt: at,
  };
}

/**
 * Applies one event. An event that does not apply to the current phase is
 * ignored (returns the record unchanged), which makes the machine idempotent
 * for repeated browser events and for a replayed record after a restart.
 */
export function applyEvent(record: HandoffRecord, event: HandoffEvent): HandoffRecord {
  const next = (phase: HandoffPhase, extra: Partial<HandoffRecord> = {}): HandoffRecord => ({
    ...record,
    ...extra,
    phase,
    updatedAt: event.at,
  });

  switch (event.type) {
    case 'pause_requested':
      return record.phase === 'detected' ? next('pause_requested') : record;

    case 'pause_failed':
      return ['detected', 'pause_requested', 'paused'].includes(record.phase)
        ? next('fallback', { reason: event.reason })
        : record;

    case 'paused':
      return record.phase === 'pause_requested' ? next('paused') : record;

    case 'preparing':
      return record.phase === 'paused' ? next('engine_prepare') : record;

    case 'prepare_failed':
      return ['paused', 'engine_prepare'].includes(record.phase)
        ? next('fallback', { reason: event.reason })
        : record;

    case 'prepared':
      return ['paused', 'engine_prepare'].includes(record.phase)
        ? next('engine_accepted', { jobId: event.jobId })
        : record;

    case 'browser_cancelled':
      // The browser item may have completed between pause and cancel.
      return record.phase === 'engine_accepted' ? next('browser_cancelled') : record;

    case 'cancel_failed':
      // The prepared job must be discarded: the browser item still owns the
      // transfer, so keeping the job would duplicate it (PRD 8, step 7).
      return record.phase === 'engine_accepted'
        ? next('discard_job', { reason: 'HANDOFF_ROLLBACK' })
        : record;

    case 'committed':
      return record.phase === 'browser_cancelled' ? next('managed') : record;

    case 'error':
      if (record.phase === 'engine_accepted' || record.phase === 'browser_cancelled') {
        return next('discard_job', { reason: event.reason });
      }
      if (isTerminal(record)) return record;
      return next('fallback', { reason: event.reason });
  }
}

/** How a stale record is reconciled after a service-worker restart. */
export type ReconcileAction = 'discard' | 'commit' | 'rollback' | 'none';

export function reconcile(record: HandoffRecord): ReconcileAction {
  if (needsCommit(record)) return 'commit';
  if (needsBrowserResume(record)) return 'rollback';
  if (record.phase === 'discard_job') return 'discard';
  if (isTerminal(record)) return 'none';
  // Interrupted before the engine accepted anything: the browser item was
  // either never paused or can be resumed, so give it back to the browser.
  return 'rollback';
}
