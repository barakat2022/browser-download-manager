import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  applyEvent,
  needsBrowserResume,
  needsCommit,
  reconcile,
  startHandoff,
  type HandoffRecord,
} from '../shared/handoff.js';

const start = (): HandoffRecord =>
  startHandoff({ downloadId: 7, url: 'https://example.com/a.zip', origin: 'https://example.com' }, 1_000);

test('happy path reaches managed', () => {
  let record = start();
  record = applyEvent(record, { type: 'pause_requested', at: 1_001 });
  assert.equal(record.phase, 'pause_requested');
  record = applyEvent(record, { type: 'paused', at: 1_002 });
  record = applyEvent(record, { type: 'preparing', at: 1_003 });
  record = applyEvent(record, { type: 'prepared', at: 1_004, jobId: 'job-1' });
  assert.equal(record.phase, 'engine_accepted');
  assert.equal(record.jobId, 'job-1');
  record = applyEvent(record, { type: 'browser_cancelled', at: 1_005 });
  record = applyEvent(record, { type: 'committed', at: 1_006 });
  assert.equal(record.phase, 'managed');
  assert.equal(reconcile(record), 'none');
});

test('a pause failure falls back and resumes the browser item', () => {
  const record = applyEvent(start(), { type: 'pause_requested', at: 1_001 });
  const failed = applyEvent(record, { type: 'pause_failed', at: 1_002, reason: 'HANDOFF_ROLLBACK' });
  assert.equal(failed.phase, 'fallback');
  assert.equal(failed.reason, 'HANDOFF_ROLLBACK');
  assert.ok(needsBrowserResume(failed));
  assert.equal(reconcile(failed), 'rollback');
});

test('a prepare failure never cancels the browser item', () => {
  let record = start();
  record = applyEvent(record, { type: 'pause_requested', at: 2 });
  record = applyEvent(record, { type: 'paused', at: 3 });
  record = applyEvent(record, { type: 'preparing', at: 4 });
  const failed = applyEvent(record, { type: 'prepare_failed', at: 5, reason: 'RANGE_UNSUPPORTED' });
  assert.equal(failed.phase, 'fallback');
  assert.equal(failed.reason, 'RANGE_UNSUPPORTED');
  assert.ok(needsBrowserResume(failed));
});

test('a cancel failure discards the prepared job', () => {
  let record = start();
  record = applyEvent(record, { type: 'pause_requested', at: 2 });
  record = applyEvent(record, { type: 'paused', at: 3 });
  record = applyEvent(record, { type: 'prepared', at: 4, jobId: 'job-9' });
  const discarded = applyEvent(record, { type: 'cancel_failed', at: 5 });
  assert.equal(discarded.phase, 'discard_job');
  assert.equal(reconcile(discarded), 'discard');
  assert.equal(discarded.jobId, 'job-9');
});

test('an accepted but not committed job is committed after a restart', () => {
  let record = start();
  record = applyEvent(record, { type: 'pause_requested', at: 2 });
  record = applyEvent(record, { type: 'paused', at: 3 });
  record = applyEvent(record, { type: 'prepared', at: 4, jobId: 'job-2' });
  record = applyEvent(record, { type: 'browser_cancelled', at: 5 });
  assert.ok(needsCommit(record));
  assert.equal(reconcile(record), 'commit');
});

test('an interrupted early handoff rolls back', () => {
  const record = applyEvent(start(), { type: 'pause_requested', at: 2 });
  assert.equal(reconcile(record), 'rollback');
});

test('repeated events are idempotent', () => {
  let record = start();
  record = applyEvent(record, { type: 'pause_requested', at: 2 });
  const once = applyEvent(record, { type: 'paused', at: 3 });
  const twice = applyEvent(once, { type: 'paused', at: 3 });
  assert.deepEqual(once, twice);
  const committed = applyEvent(once, { type: 'committed', at: 4 });
  assert.equal(committed.phase, 'paused', 'commit before cancel is ignored');
});

test('out-of-order events do not skip a step', () => {
  let record = start();
  record = applyEvent(record, { type: 'prepared', at: 2, jobId: 'x' });
  assert.equal(record.phase, 'detected');
  record = applyEvent(record, { type: 'browser_cancelled', at: 3 });
  assert.equal(record.phase, 'detected');
});

test('a terminal record is not reopened', () => {
  let record = applyEvent(start(), { type: 'pause_failed', at: 2, reason: 'HANDOFF_ROLLBACK' });
  record = applyEvent(record, { type: 'paused', at: 3 });
  assert.equal(record.phase, 'fallback');
});
