// MV3 service worker (PRD 6.1, 8, EXT-002…EXT-012).
//
// Rules this file follows:
// * nothing important lives in a module global: the service worker can be
//   suspended between any two lines, so handoff state is persisted before
//   the browser item is touched again;
// * the browser download is only cancelled after the engine accepted the job;
// * every failure before that point resumes the browser download;
// * a duplicate event for the same download id is ignored, never duplicated;
// * only request metadata is observed (never bodies, never cookies), and
//   nothing from a page is ever treated as a command.

import { isReasonCode, type ReasonCode } from '../shared/codes.js';
import {
  applyEvent,
  reconcile,
  startHandoff,
  type HandoffEvent,
  type HandoffRecord,
} from '../shared/handoff.js';
import {
  defaultSettings,
  engineSettings,
  normalizeHost,
  resolveLocale,
  sanitizeSettings,
  type ExtensionSettings,
} from '../shared/settings.js';
import {
  automaticEligibility,
  displayUrl,
  hostOf,
  isExcluded,
  manualEligibility,
  SAFE_DANGER_STATES,
} from '../shared/url.js';
import { t } from '../shared/i18n.js';
import { isJobSummary, type JobSummary, type ProgressEvent } from '../shared/protocol.js';
import { NativeBridge, type EngineError, type EngineStatus } from './native.js';

const bridge = new NativeBridge();
const contextMenuId = 'bdm-download-link';

interface ObservedRequest {
  url: string;
  method: string;
  initiator: string;
  time: number;
}

interface FallbackRecord {
  downloadId: number;
  host: string;
  url: string;
  reason: ReasonCode;
  at: number;
  diagnostic?: 'matched-non-get' | 'handler-failed';
}

interface RuntimeState {
  settings: ExtensionSettings | null;
  jobs: Map<string, JobSummary>;
  browserItems: Map<string, JobSummary>;
  progress: Map<string, ProgressEvent>;
  fallbacks: FallbackRecord[];
  observed: ObservedRequest[];
  watching: boolean;
  ownDownloads: Set<number>;
  busy: Set<number>;
}

const state: RuntimeState = {
  settings: null,
  jobs: new Map(),
  browserItems: new Map(),
  progress: new Map(),
  fallbacks: [],
  observed: [],
  watching: false,
  ownDownloads: new Set(),
  busy: new Set(),
};

const OBSERVATION_WINDOW_MS = 30_000;
const MAX_OBSERVED = 200;
const MAX_FALLBACKS = 50;
const HANDOFFS_KEY = 'handoffs';

// Handoff records are read-modify-written. Two handoffs that start at the same
// moment must not overwrite each other's record, or a crash would lose one.
let handoffWrites: Promise<unknown> = Promise.resolve();
function serializeHandoffWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = handoffWrites.then(task, task);
  handoffWrites = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------------------
// Settings and persisted handoffs
// ---------------------------------------------------------------------------

/** The engine's own default folder, which is the real user Downloads folder. */
async function engineDefaultDownloadDir(): Promise<string | null> {
  if (!bridge.isConnected()) return null;
  try {
    const reply = await bridge.request('settings.get', {});
    const dir = (reply.payload as { settings?: { downloadDir?: unknown } } | undefined)?.settings
      ?.downloadDir;
    return typeof dir === 'string' && dir.trim() !== '' ? dir : null;
  } catch {
    return null;
  }
}

async function loadSettings(): Promise<ExtensionSettings> {
  if (state.settings) return state.settings;
  const stored = await chrome.storage.local.get(['settings']);
  const raw = stored.settings as Partial<ExtensionSettings> | undefined;
  // Until the folder is known, the engine's default applies (it substitutes
  // the real user profile folder for an empty value). This replaces a guessed
  // absolute path that was wrong on almost every machine.
  const fallbackDir = (await engineDefaultDownloadDir()) ?? '';
  const sanitized = sanitizeSettings(raw ?? {}, fallbackDir);
  state.settings = sanitized.settings;
  // Restore persisted fallback diagnostics so a rejection reason survives
  // service-worker restarts and stays visible in the dashboard.
  if (state.fallbacks.length === 0) {
    try {
      const fallbackStored = await chrome.storage.local.get(['fallbacks']);
      const persisted = fallbackStored.fallbacks;
      if (Array.isArray(persisted)) {
        const cutoff = Date.now() - 48 * 60 * 60 * 1000;
        state.fallbacks = persisted
          .filter((record): record is FallbackRecord => isFallbackRecord(record) && record.at >= cutoff)
          .slice(0, MAX_FALLBACKS);
      }
    } catch {
      // Diagnostics are best-effort.
    }
  }
  return sanitized.settings;
}

function isFallbackRecord(value: unknown): value is FallbackRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<FallbackRecord>;
  return (
    typeof record.downloadId === 'number' &&
    typeof record.url === 'string' &&
    typeof record.at === 'number' &&
    isReasonCode(record.reason) &&
    (record.diagnostic === undefined ||
      record.diagnostic === 'matched-non-get' ||
      record.diagnostic === 'handler-failed')
  );
}

/** Adopts the engine's download folder on first run and pushes the settings. */
async function syncSettingsWithEngine(): Promise<void> {
  const settings = await loadSettings();
  if (settings.downloadDir.trim() === '') {
    const dir = await engineDefaultDownloadDir();
    if (dir) {
      settings.downloadDir = dir;
      await saveSettings(settings);
    }
  }
  await applyEngineSettings(settings);
}

async function saveSettings(next: ExtensionSettings): Promise<void> {
  const sanitized = sanitizeSettings(next, next.downloadDir).settings;
  state.settings = sanitized;
  await chrome.storage.local.set({ settings: sanitized });
}

async function loadHandoffs(): Promise<Record<string, HandoffRecord>> {
  const stored = await chrome.storage.local.get([HANDOFFS_KEY]);
  const raw = stored[HANDOFFS_KEY];
  if (typeof raw !== 'object' || raw === null) return {};
  return raw as Record<string, HandoffRecord>;
}

function persistHandoff(record: HandoffRecord): Promise<void> {
  return serializeHandoffWrite(async () => {
    const handoffs = await loadHandoffs();
    handoffs[String(record.downloadId)] = record;
    await chrome.storage.local.set({ [HANDOFFS_KEY]: handoffs });
  });
}

function forgetHandoff(downloadId: number): Promise<void> {
  return serializeHandoffWrite(async () => {
    const handoffs = await loadHandoffs();
    delete handoffs[String(downloadId)];
    await chrome.storage.local.set({ [HANDOFFS_KEY]: handoffs });
  });
}

// ---------------------------------------------------------------------------
// Badge, notifications and diagnostics
// ---------------------------------------------------------------------------

function activeJobs(): JobSummary[] {
  return [...state.jobs.values()].filter((job) =>
    ['prepared', 'queued', 'downloading', 'waiting_network', 'retrying', 'paused', 'finalizing'].includes(
      job.state,
    ),
  );
}

async function updateBadge(): Promise<void> {
  const active = activeJobs().length;
  const failed = [...state.jobs.values()].filter((job) => job.state === 'failed').length;
  // "3!1" reads as three active and one failed; a lone failure is just "!1".
  const text = active > 0 ? `${active}${failed > 0 ? `!${failed}` : ''}` : failed > 0 ? `!${failed}` : '';
  await chrome.action.setBadgeBackgroundColor({ color: failed > 0 ? '#b3261e' : '#1b6ef3' });
  await chrome.action.setBadgeText({ text: text.slice(0, 8) });
}

async function notify(settings: ExtensionSettings, locale: 'en' | 'ar', job: JobSummary, state_: string): Promise<void> {
  if (!settings.notifications) return;
  if (settings.notificationsOnFailureOnly && state_ !== 'failed') return;
  // Static import only: dynamic import() is disallowed in service workers
  // ("import() is disallowed on ServiceWorkerGlobalScope") and threw on
  // every completion/failure notification.
  await chrome.notifications.create({
    type: 'basic',
    iconUrl: chrome.runtime.getURL('ui/icons/icon128.png'),
    title: t(locale, 'app.title'),
    message:
      state_ === 'completed'
        ? `${t(locale, 'notify.completed')}: ${job.filename}`
        : `${t(locale, 'notify.failed')}: ${job.filename}`,
  });
}

function persistFallbacks(): void {
  try {
    void chrome.storage.local.set({ fallbacks: state.fallbacks }).catch(() => undefined);
  } catch {
    // Diagnostics are best-effort.
  }
}

function recordFallback(
  facts: { downloadId: number; url: string },
  reason: ReasonCode,
  diagnostic?: FallbackRecord['diagnostic'],
): void {
  const host = hostOf(facts.url) ?? '';
  const url = displayUrl(facts.url);
  state.fallbacks = [
    {
      downloadId: facts.downloadId,
      host,
      url,
      reason,
      at: Date.now(),
      ...(diagnostic ? { diagnostic } : {}),
    },
    ...state.fallbacks.filter(
      (fallback) =>
        fallback.downloadId !== facts.downloadId && (!url || fallback.url !== url),
    ),
  ].slice(0, MAX_FALLBACKS);
  persistFallbacks();
}

/** Drops a stale rejection once the same download is captured after all. */
function clearFallback(downloadId: number, url: string): void {
  const displayedUrl = displayUrl(url);
  if (
    !state.fallbacks.some(
      (fallback) =>
        fallback.downloadId === downloadId ||
        (displayedUrl !== '' && fallback.url === displayedUrl),
    )
  ) {
    return;
  }
  state.fallbacks = state.fallbacks.filter(
    (fallback) =>
      fallback.downloadId !== downloadId &&
      (displayedUrl === '' || fallback.url !== displayedUrl),
  );
  persistFallbacks();
}

// ---------------------------------------------------------------------------
// Request observation for correlation (optional webRequest permission)
// ---------------------------------------------------------------------------

const OBSERVED_KEY = 'observedRequests';

/**
 * A named listener so it can be removed again.
 *
 * An anonymous one could only be added: turning automatic capture off left it
 * running, and enabling it twice registered it twice, which made every request
 * look ambiguous and silently disabled capture for every download.
 *
 * Observations are also mirrored to session storage: the service worker can
 * be suspended between the request and the download it creates, and memory
 * alone would lose the correlation evidence that proves the method was GET.
 */
function observeRequest(details: chrome.webRequest.RequestDetails): void {
  if (!state.watching || !details.url.startsWith('http')) return;
  state.observed.push({
    url: details.url,
    method: details.method,
    initiator: details.initiator ?? '',
    time: Date.now(),
  });
  if (state.observed.length > MAX_OBSERVED) {
    state.observed.splice(0, state.observed.length - MAX_OBSERVED);
  }
  try {
    void chrome.storage.session
      .set({ [OBSERVED_KEY]: state.observed.slice(-MAX_OBSERVED) })
      .catch(() => undefined);
  } catch {
    // Session storage is best-effort; the in-memory ring still applies.
  }
}

function isObservedRequest(value: unknown): value is ObservedRequest {
  if (typeof value !== 'object' || value === null) return false;
  const request = value as Partial<ObservedRequest>;
  return (
    typeof request.url === 'string' &&
    typeof request.method === 'string' &&
    typeof request.time === 'number'
  );
}

async function restoreObserved(): Promise<void> {
  try {
    const stored = await chrome.storage.session.get([OBSERVED_KEY]);
    const raw = stored[OBSERVED_KEY];
    if (Array.isArray(raw)) {
      state.observed = raw.filter(isObservedRequest).slice(-MAX_OBSERVED);
    }
  } catch {
    // A fresh browser session has nothing to restore.
  }
}

/** Started during initial evaluation so a waking download can await it. */
const observedReady: Promise<void> = restoreObserved();

/**
 * Registers the observer. This runs synchronously during startup: a listener
 * added only after an `await` misses the very request that woke the service
 * worker, which silently turned every capture into "method unknown".
 * `webRequest` is a required permission in the manifest, so registering
 * eagerly is safe; `stopWatching` removes it again when capture is off.
 */
function registerObserver(): boolean {
  try {
    chrome.webRequest.onBeforeRequest.removeListener(observeRequest);
    chrome.webRequest.onBeforeRequest.addListener(observeRequest, {
      urls: ['http://*/*', 'https://*/*'],
    });
    state.watching = true;
    return true;
  } catch {
    state.watching = false;
    return false;
  }
}

registerObserver();

async function startWatching(): Promise<boolean> {
  if (state.watching) return true;
  const granted = await chrome.permissions.contains({ permissions: ['webRequest'] });
  if (!granted) return false;
  return registerObserver();
}

function stopWatching(): void {
  if (!state.watching) return;
  try {
    chrome.webRequest.onBeforeRequest.removeListener(observeRequest);
  } catch {
    // Already gone.
  }
  state.watching = false;
}

const UNSAFE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

/**
 * Correlates a download with the requests observed for its URL(s). Both the
 * requested URL and the final URL after redirects are matched, fragments are
 * ignored, and only body-carrying methods count against the download:
 * duplicate GET observations (retries, pre-scans) still prove a GET.
 */
function correlationFor(
  urls: readonly string[],
  at: number,
): { getMatchCount: number; sawPost: boolean } {
  const cutoff = at - OBSERVATION_WINDOW_MS;
  state.observed = state.observed.filter((observed) => observed.time >= cutoff);
  // Browsers disagree on percent-encoding (e.g. literal `[` in a filename
  // versus `%5B`), so match on both the raw and decoded forms.
  const formsOf = (value: string): string[] => {
    const stripped = value.split('#')[0] ?? value;
    let decoded = stripped;
    try {
      decoded = decodeURIComponent(stripped);
    } catch {
      // Malformed escape sequence: keep the raw form only.
    }
    return decoded === stripped ? [stripped] : [stripped, decoded];
  };
  const candidates = new Set(urls.filter((url) => url !== '').flatMap(formsOf));
  let getMatchCount = 0;
  let sawPost = false;
  for (const observed of state.observed) {
    if (!formsOf(observed.url).some((form) => candidates.has(form))) continue;
    const method = observed.method.toUpperCase();
    if (method === 'GET') getMatchCount += 1;
    else if (UNSAFE_METHODS.includes(method)) sawPost = true;
  }
  return { getMatchCount, sawPost };
}

// ---------------------------------------------------------------------------
// Handoff
// ---------------------------------------------------------------------------

async function itemById(id: number): Promise<chrome.downloads.DownloadItem | null> {
  const items = await chrome.downloads.search({ id });
  return items[0] ?? null;
}

async function resumeBrowserItem(downloadId: number): Promise<void> {
  const item = await itemById(downloadId);
  if (!item) return;
  if (item.state === 'in_progress' && item.paused) {
    try {
      await chrome.downloads.resume(downloadId);
    } catch {
      // The browser owns it again either way.
    }
  }
}

async function handleCreated(item: chrome.downloads.DownloadItem): Promise<void> {
  if (state.ownDownloads.has(item.id) || item.byExtensionId === chrome.runtime.id) {
    return;
  }
  const url = item.finalUrl || item.url;
  // These reads are independent. Avoid serial storage round-trips before the
  // pause so short browser downloads have the smallest possible race window.
  const [settings, duplicate] = await Promise.all([loadSettings(), loadHandoffs()]);
  if (duplicate[String(item.id)]) {
    // A repeated event for a download we already handled: never duplicate.
    return;
  }

  await observedReady;
  const correlation = correlationFor(
    [item.url, item.finalUrl].filter((candidate): candidate is string => Boolean(candidate)),
    Date.now(),
  );
  // Do not wait for native messaging before pausing the browser item: a small
  // image can finish during the hello handshake and can no longer be handed
  // off. A known-missing or version-mismatched host is rejected immediately;
  // otherwise the actual connection is awaited after the durable pause.
  const engineStatus = bridge.currentStatus();
  const engineCanConnect = engineStatus !== 'notInstalled' && engineStatus !== 'versionMismatch';
  const eligibility = automaticEligibility(
    {
      url: item.url,
      finalUrl: item.finalUrl,
      danger: item.danger,
      incognito: item.incognito,
      byExtensionId: item.byExtensionId,
      state: item.state,
      getMatchCount: correlation.getMatchCount,
      sawPost: correlation.sawPost,
    },
    {
      autoCapture: settings.autoCapture,
      engineConnected: engineCanConnect,
      exclusions: settings.exclusions,
      extensionId: chrome.runtime.id,
    },
  );
  if (!eligibility.ok) {
    recordFallback(
      { downloadId: item.id, url },
      eligibility.reason,
      eligibility.reason === 'CAPTURE_METHOD_UNKNOWN' && correlation.sawPost
        ? 'matched-non-get'
        : undefined,
    );
    return;
  }
  clearFallback(item.id, url);

  if (state.busy.has(item.id)) return;
  state.busy.add(item.id);
  try {
    await runHandoff(item, url, correlation.getMatchCount === 0);
  } finally {
    state.busy.delete(item.id);
  }
}

async function runHandoff(
  item: chrome.downloads.DownloadItem,
  url: string,
  unverifiedMethod: boolean,
): Promise<void> {
  const at = () => Date.now();
  let record = startHandoff(
    { downloadId: item.id, url, origin: new URL(url).origin },
    at(),
  );
  await persistHandoff(record);

  const step = async (event: HandoffEvent, next: HandoffRecord): Promise<HandoffRecord> => {
    record = applyEvent(record, event);
    await persistHandoff(record);
    return record;
  };

  // 1. Persist and pause before any native-host wait; the browser keeps the
  // bytes, and the durable record lets startup reconciliation recover a crash.
  await step({ type: 'pause_requested', at: at() }, record);
  try {
    await chrome.downloads.pause(item.id);
  } catch {
    await step({ type: 'pause_failed', at: at(), reason: 'HANDOFF_ROLLBACK' }, record);
    recordFallback({ downloadId: item.id, url }, 'HANDOFF_ROLLBACK');
    await resumeBrowserItem(item.id);
    await forgetHandoff(item.id);
    return;
  }

  // 2. Verify it really stopped before asking the engine to take over.
  const paused = await itemById(item.id);
  if (!paused || paused.state !== 'in_progress' || !paused.paused) {
    await step({ type: 'pause_failed', at: at(), reason: 'HANDOFF_ROLLBACK' }, record);
    recordFallback({ downloadId: item.id, url }, 'HANDOFF_ROLLBACK');
    await resumeBrowserItem(item.id);
    await forgetHandoff(item.id);
    return;
  }
  await step({ type: 'paused', at: at() }, record);
  await step({ type: 'preparing', at: at() }, record);

  // 3. The engine validates, reserves the destination and inserts the job.
  try {
    // This service worker may have woken for this download with the native
    // hello still in flight. Wait only after the browser item is safely paused.
    if (!(await bridge.whenConnected())) {
      throw {
        code: 'ENGINE_NOT_CONNECTED',
        message: 'the native host did not connect in time',
      } satisfies EngineError;
    }
    const prepared = await bridge.request('download.prepare', {
      url,
      handoffKey: String(item.id),
      mode: 'automatic',
      unverifiedMethod,
    });
    const payload = prepared.payload as { jobId?: unknown } | undefined;
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : null;
    if (!jobId) throw { code: 'PROTOCOL_INVALID', message: 'no job id' } satisfies EngineError;
    await step({ type: 'prepared', at: at(), jobId }, record);
  } catch (error) {
    const code = reasonOf(error, 'HANDOFF_ROLLBACK');
    await step({ type: 'prepare_failed', at: at(), reason: code }, record);
    recordFallback({ downloadId: item.id, url }, code);
    // Nothing was cancelled: the browser download is resumed and kept.
    await resumeBrowserItem(item.id);
    await forgetHandoff(item.id);
    await refreshJobs();
    return;
  }

  // 4. Only now is the original browser item cancelled.
  try {
    await chrome.downloads.cancel(item.id);
  } catch {
    // The cancel did not take effect: discard the prepared job so the same
    // file is never downloaded twice, and make sure the browser item is not
    // left paused, which would look like a lost download.
    await step({ type: 'cancel_failed', at: at() }, record);
    await discardJob(record.jobId);
    recordFallback({ downloadId: item.id, url }, 'HANDOFF_ROLLBACK');
    await resumeBrowserItem(item.id);
    await forgetHandoff(item.id);
    await refreshJobs();
    return;
  }

  const afterCancel = await itemById(item.id);
  if (afterCancel && afterCancel.state === 'complete') {
    await step({ type: 'cancel_failed', at: at() }, record);
    await discardJob(record.jobId);
    await forgetHandoff(item.id);
    await refreshJobs();
    return;
  }

  await step({ type: 'browser_cancelled', at: at() }, record);

  // 5. Commit. The handoff record is persisted first, so a disconnect here is
  //    reconciled by `reconcileHandoffs` on the next start.
  try {
    await bridge.request('download.commit', { jobId: record.jobId });
    await step({ type: 'committed', at: at() }, record);
    await forgetHandoff(item.id);
  } catch (error) {
    const code = reasonOf(error, 'HANDOFF_ROLLBACK');
    recordFallback({ downloadId: item.id, url }, code);
    // The record stays: the job is prepared and will be committed after a
    // reconnect rather than lost.
  }
  await refreshJobs();
}

async function discardJob(jobId: string | undefined): Promise<void> {
  if (!jobId) return;
  try {
    await bridge.request('download.remove', { jobId, deleteFile: false });
  } catch {
    // The engine will reconcile it on the next connection.
  }
}

function reasonOf(error: unknown, fallback: ReasonCode): ReasonCode {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (isReasonCode(code)) return code;
  }
  return fallback;
}

/**
 * Resolves a record that a crash left between "engine prepared" and
 * "committed".
 *
 * The phase alone cannot tell whether the browser item was already cancelled,
 * so the browser item's real state decides:
 *   in_progress  → it was paused, not cancelled: discard the prepared job and
 *                  give the download back to the browser (no duplicate file);
 *   complete     → the browser already saved it: discard the job;
 *   interrupted  → the browser item is gone: commit, or the download is lost.
 */
async function finishOrReturn(record: HandoffRecord): Promise<void> {
  const item = await itemById(record.downloadId);
  if (item && item.state === 'in_progress') {
    await discardJob(record.jobId);
    await resumeBrowserItem(record.downloadId);
    recordFallback({ downloadId: record.downloadId, url: record.url }, 'HANDOFF_ROLLBACK');
    await forgetHandoff(record.downloadId);
    return;
  }
  if (item && item.state === 'complete') {
    await discardJob(record.jobId);
    await forgetHandoff(record.downloadId);
    return;
  }
  if (record.jobId) {
    await bridge.request('download.commit', { jobId: record.jobId });
  }
  await forgetHandoff(record.downloadId);
}

/** Reconciles persisted handoffs after a service-worker restart. */
async function reconcileHandoffs(): Promise<void> {
  const handoffs = await loadHandoffs();
  for (const [key, record] of Object.entries(handoffs)) {
    const action = reconcile(record);
    if (action === 'none') {
      // Terminal and already handled: drop the record, do not retry it forever.
      await forgetHandoff(record.downloadId);
      continue;
    }
    try {
      if (action === 'commit' && record.jobId) {
        await finishOrReturn(record);
        continue;
      }
      if (action === 'rollback') {
        await discardJob(record.jobId);
        await resumeBrowserItem(record.downloadId);
        recordFallback({ downloadId: record.downloadId, url: record.url }, record.reason ?? 'HANDOFF_ROLLBACK');
        await forgetHandoff(record.downloadId);
        continue;
      }
      if (action === 'discard') {
        await discardJob(record.jobId);
        await forgetHandoff(record.downloadId);
      }
    } catch {
      // Try again on the next start; nothing is deleted here.
    }
  }
}

// ---------------------------------------------------------------------------
// Engine state
// ---------------------------------------------------------------------------

async function refreshJobs(): Promise<void> {
  if (!bridge.isConnected()) {
    state.browserItems.clear();
    const items = await chrome.downloads.search({ state: 'in_progress', limit: 20 });
    for (const item of items) {
      state.browserItems.set(String(item.id), browserItemSummary(item));
    }
    await updateBadge();
    return;
  }
  try {
    const response = await bridge.request('download.list', {});
    const payload = response.payload as { jobs?: unknown[] } | undefined;
    const jobs = Array.isArray(payload?.jobs) ? payload.jobs.filter(isJobSummary) : [];
    state.jobs = new Map(jobs.map((job) => [job.jobId, job]));
    await updateBadge();
  } catch {
    // Keep the last known list; the status already shows the disconnect.
  }
}

function browserItemSummary(item: chrome.downloads.DownloadItem): JobSummary {
  return {
    jobId: `browser-${item.id}`,
    filename: item.filename.split(/[\\/]/).pop() ?? item.filename,
    destinationPath: item.filename,
    size: item.totalBytes ?? null,
    mimeType: item.mime ?? null,
    origin: hostOf(item.url) ?? '',
    state: 'downloading',
    bytesCommitted: item.bytesReceived ?? 0,
    rangeSupported: false,
    validatorKind: 'none',
    connections: 1,
    resumable: false,
    retryCount: 0,
    lastErrorCode: null,
    sha256: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  };
}

async function applyEngineSettings(settings: ExtensionSettings): Promise<void> {
  if (!bridge.isConnected()) return;
  try {
    await bridge.request('settings.update', { settings: engineSettings(settings) });
  } catch {
    // The engine clamps settings itself; a failure here is not fatal.
  }
}

// ---------------------------------------------------------------------------
// UI requests
// ---------------------------------------------------------------------------

interface UiMessage {
  type: string;
  [key: string]: unknown;
}

async function handleUiMessage(message: UiMessage): Promise<unknown> {
  const settings = await loadSettings();
  const locale = resolveLocale(settings.language, 'en');

  switch (message.type) {
    case 'state.status': {
      const status: EngineStatus = bridge.currentStatus();
      return {
        status,
        engineVersion: bridge.engineVersion(),
        settings,
        locale,
        watching: state.watching,
        jobs: [...state.jobs.values()],
        browserItems: [...state.browserItems.values()],
        progress: [...state.progress.values()],
        fallbacks: state.fallbacks,
        autoCapture: settings.autoCapture,
      };
    }
    case 'engine.connect':
      return { status: await bridge.connect() };
    case 'engine.status':
      return { status: bridge.currentStatus() };
    case 'jobs.refresh':
      await refreshJobs();
      return { jobs: [...state.jobs.values()], browserItems: [...state.browserItems.values()], progress: [...state.progress.values()] };
    case 'jobs.action': {
      const action = String(message.action ?? '');
      const jobId = String(message.jobId ?? '');
      if (!jobId) return { ok: false, reason: 'PROTOCOL_INVALID' };
      if (action === 'open' || action === 'show') {
        try {
          // The engine reveals the job's own destination file; Chrome's own
          // download list has no item for an engine-managed transfer.
          await bridge.request(`file.${action}`, { jobId });
          return { ok: true };
        } catch (error) {
          return { ok: false, reason: reasonOf(error, 'FILE_ACCESS_DENIED') };
        }
      }
      const payload: Record<string, unknown> =
        action === 'remove' || action === 'delete'
          ? { jobId, deleteFile: action === 'delete' }
          : { jobId };
      const type =
        action === 'pause'
          ? 'download.pause'
          : action === 'resume'
            ? 'download.resume'
            : action === 'cancel'
              ? 'download.cancel'
              : action === 'retry'
                ? 'download.retry'
                : action === 'remove' || action === 'delete'
                  ? 'download.remove'
                  : null;
      if (!type) return { ok: false, reason: 'PROTOCOL_INVALID' };
      try {
        await bridge.request(type, payload);
        await refreshJobs();
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: reasonOf(error, 'PROTOCOL_INVALID') };
      }
    }
    case 'settings.save': {
      const incoming = message.settings as Partial<ExtensionSettings> | undefined;
      const merged = sanitizeSettings({ ...settings, ...incoming }, settings.downloadDir);
      await saveSettings(merged.settings);
      if (merged.settings.autoCapture) {
        await startWatching();
      } else {
        stopWatching();
      }
      await applyEngineSettings(merged.settings);
      return { settings: merged.settings, adjustments: merged.adjustments };
    }
    // The permission itself is requested by the dashboard page, because
    // chrome.permissions.request needs user activation in the calling frame.
    // This handler only starts or stops observation after that decision.
    case 'autoCapture.set': {
      const enabled = message.enabled === true;
      if (!enabled) {
        stopWatching();
        await saveSettings({ ...settings, autoCapture: false });
        return { granted: false, watching: false };
      }
      const watching = await startWatching();
      await saveSettings({ ...settings, autoCapture: watching });
      return { granted: watching, watching };
    }
    case 'cookies.grant': {
      const url = String(message.url ?? '');
      const origin = (() => {
        try {
          return new URL(url).origin;
        } catch {
          return null;
        }
      })();
      if (!origin) return { granted: false, pairs: [] };
      // The dashboard page asks for the optional permission (a service worker
      // has no user activation and its request always fails) and this handler
      // only reads cookies after confirming the grant really exists.
      const granted = await chrome.permissions.contains({
        permissions: ['cookies'],
        origins: [`${origin}/*`],
      });
      if (!granted) return { granted: false, pairs: [] };
      const cookies = await chrome.cookies.getAll({ url: `${origin}/` });
      // Values stay in this reply only: they are never persisted, logged or
      // shown in the dashboard.
      return {
        granted: true,
        pairs: cookies.map((cookie) => [cookie.name, cookie.value] as [string, string]),
        origin,
      };
    }
    case 'cookies.resume': {
      const jobId = String(message.jobId ?? '');
      const url = String(message.url ?? '');
      const pairList = Array.isArray(message.pairs) ? (message.pairs as [string, string][]) : [];
      const origin = (() => {
        try {
          return new URL(url).origin;
        } catch {
          return null;
        }
      })();
      if (!origin || !jobId) return { ok: false, reason: 'PROTOCOL_INVALID' };
      try {
        await bridge.request('download.resume', {
          jobId,
          cookies: { origin, pairs: pairList },
        });
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: reasonOf(error, 'PROTOCOL_INVALID') };
      }
    }
    case 'add.url': {
      const url = String(message.url ?? '');
      const filename = typeof message.filename === 'string' ? message.filename : undefined;
      const eligibility = manualEligibility(url);
      if (!eligibility.ok) return { ok: false, reason: eligibility.reason };
      if (!bridge.isConnected()) {
        return { ok: false, reason: 'ENGINE_NOT_CONNECTED', needsEngine: true, url };
      }
      try {
        const prepared = await bridge.request('download.prepare', {
          url,
          mode: 'manual',
          filename,
          // The engine ANDs this with its own setting, so a private address
          // is reachable only when the user enabled the manual opt-in.
          allowPrivateManual: settings.allowPrivateNetworkManual,
        });
        const jobId = (prepared.payload as { jobId?: unknown } | undefined)?.jobId;
        if (typeof jobId !== 'string') return { ok: false, reason: 'PROTOCOL_INVALID' };
        await bridge.request('download.commit', { jobId });
        await refreshJobs();
        return { ok: true, jobId };
      } catch (error) {
        return { ok: false, reason: reasonOf(error, 'PROTOCOL_INVALID') };
      }
    }
    case 'exclusions.add': {
      const host = normalizeHost(String(message.host ?? ''));
      if (!host) return { ok: false };
      const exclusions = [...new Set([...settings.exclusions, host])];
      await saveSettings({ ...settings, exclusions });
      return { ok: true, exclusions };
    }
    case 'exclusions.remove': {
      const host = normalizeHost(String(message.host ?? ''));
      const exclusions = settings.exclusions.filter((entry) => entry !== host);
      await saveSettings({ ...settings, exclusions });
      return { ok: true, exclusions };
    }
    case 'pendingAdd.take': {
      const stored = await chrome.storage.session.get(['pendingAdd']);
      const url = typeof stored.pendingAdd === 'string' ? stored.pendingAdd : null;
      if (url) await chrome.storage.session.remove(['pendingAdd']);
      return { url };
    }
    case 'engine.settings.apply':
      await applyEngineSettings(settings);
      return { ok: true };
    default:
      return { ok: false, reason: 'PROTOCOL_INVALID' };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (typeof message !== 'object' || message === null) return false;
  const typed = message as UiMessage;
  if (typeof typed.type !== 'string') return false;
  void handleUiMessage(typed)
    .then((result) => sendResponse(result))
    .catch((error: unknown) => {
      sendResponse({ ok: false, reason: reasonOf(error, 'PROTOCOL_INVALID') });
    });
  return true;
});

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

bridge.onStatus((status) => {
  if (status === 'connected') {
    void reconcileHandoffs();
    void refreshJobs();
    void syncSettingsWithEngine();
  }
});

bridge.onEvent((envelope) => {
  const payload = envelope.payload as Partial<ProgressEvent> | undefined;
  if (!payload || typeof payload.jobId !== 'string') return;
  const event: ProgressEvent = {
    jobId: payload.jobId,
    state: typeof payload.state === 'string' ? payload.state : 'downloading',
    bytes: typeof payload.bytes === 'number' ? payload.bytes : 0,
    total: typeof payload.total === 'number' ? payload.total : null,
    speedBps: typeof payload.speedBps === 'number' ? payload.speedBps : 0,
    connections: typeof payload.connections === 'number' ? payload.connections : 1,
    reason: isReasonCode(payload.reason) ? payload.reason : null,
  };
  state.progress.set(event.jobId, event);
  const known = state.jobs.get(event.jobId);
  if (known) {
    state.jobs.set(event.jobId, {
      ...known,
      state: event.state,
      bytesCommitted: event.bytes,
      size: event.total ?? known.size,
      lastErrorCode: event.reason ?? known.lastErrorCode,
    });
  }
  if (event.state === 'completed' || event.state === 'failed') {
    void refreshJobs();
    void loadSettings().then(async (settings) => {
      const locale = resolveLocale(settings.language, 'en');
      const job = state.jobs.get(event.jobId);
      if (job) await notify(settings, locale, job, event.state);
    });
  }
});

chrome.downloads.onCreated.addListener((item) => {
  void handleCreatedSafely(item);
});

// The browser's safety scan can clear a download seconds after it was
// created (dangerous -> safe / deepScannedSafe). Re-evaluate then instead of
// leaving the download in the browser because of a verdict that has passed;
// every existing guard (own downloads, persisted handoffs, busy ids) still
// applies inside handleCreated.
chrome.downloads.onChanged.addListener((delta) => {
  const danger = delta.danger?.current;
  if (!danger || !SAFE_DANGER_STATES.includes(danger)) return;
  void (async () => {
    const item = await itemById(delta.id);
    if (!item || item.state !== 'in_progress') return;
    await handleCreatedSafely(item);
  })();
});

/**
 * Event listeners must not leave rejected promises unobserved. If a failure
 * happens mid-handoff, reconcile its durable record first; that state machine
 * decides whether to resume the browser item or commit the engine job.
 */
async function handleCreatedSafely(item: chrome.downloads.DownloadItem): Promise<void> {
  try {
    await handleCreated(item);
  } catch (error) {
    const reason = reasonOf(error, 'HANDOFF_ROLLBACK');
    console.error(`[bdm] download event handler failed (id=${item.id}, reason=${reason})`);
    const url = item.finalUrl || item.url;
    try {
      const handoffs = await loadHandoffs();
      if (handoffs[String(item.id)]) {
        await reconcileHandoffs();
        return;
      }
    } catch {
      // Keep the browser's existing state if persistence cannot be inspected.
    }
    recordFallback({ downloadId: item.id, url }, reason, 'handler-failed');
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  void chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({
      id: contextMenuId,
      title: 'Download with Manager',
      contexts: ['link'],
      targetUrlPatterns: ['http://*/*', 'https://*/*'],
    });
  });
  void loadSettings().then(async (settings) => {
    if (details.reason === 'install' || details.reason === 'update') {
      // Browser downloads are taken over from the first run. The site access is
      // a required permission, so Chrome asked for it once at install; there is
      // no per-download prompt and nothing to paste into the dashboard.
      if (await startWatching()) {
        await saveSettings({ ...settings, autoCapture: true });
      }
    }
    await bridge.connect();
  });
});

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId !== contextMenuId || !info.linkUrl) return;
  void chrome.storage.session
    .set({ pendingAdd: info.linkUrl })
    .then(() => chrome.runtime.openOptionsPage());
});

chrome.runtime.onStartup.addListener(() => {
  void loadSettings().then(async (settings) => {
    if (settings.autoCapture) await startWatching();
    else stopWatching();
    await bridge.connect();
  });
});

// The service worker also starts when an event wakes it: connect eagerly so a
// download created right after a restart is not automatically skipped. The
// observer is already registered synchronously above; when the user has
// capture off, remove it again as soon as the settings are known.
void loadSettings().then(async (settings) => {
  if (settings.autoCapture) await startWatching();
  else stopWatching();
  await bridge.connect();
});

export { isExcluded };
