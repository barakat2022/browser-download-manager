// Dashboard. Every row and action is connected to a real engine operation.
// Unknown values show a dash; no ETA or speed is invented, and browser-managed
// downloads are kept out of the list, behind a quiet counter that opens their
// own sheet. Layout is logical, so Arabic mirrors with the same markup, and
// technical strings are pinned to LTR so the bidi algorithm never reorders a
// size, a speed or a path.

import {
  etaSeconds,
  formatBytes,
  formatEta,
  formatSpeed,
  reasonText,
  t,
} from '../shared/i18n.js';
import type { JobSummary, ProgressEvent } from '../shared/protocol.js';
import type { ExtensionSettings } from '../shared/settings.js';

interface FallbackRecord {
  downloadId: number;
  host: string;
  url: string;
  reason: string;
  at: number;
  diagnostic?: 'matched-non-get' | 'handler-failed';
}

interface Snapshot {
  status: string;
  engineVersion?: string | null;
  settings: ExtensionSettings;
  locale: 'en' | 'ar';
  watching: boolean;
  jobs: JobSummary[];
  browserItems: JobSummary[];
  progress: ProgressEvent[];
  fallbacks: FallbackRecord[];
  autoCapture: boolean;
}

const DEFAULT_TAB = {
  id: 'active',
  label: 'tab.active',
  states: ['prepared', 'queued', 'downloading', 'waiting_network', 'retrying', 'finalizing'],
};

const TABS: { id: string; label: string; states: string[] }[] = [
  DEFAULT_TAB,
  { id: 'queued', label: 'tab.queued', states: ['queued', 'prepared'] },
  { id: 'paused', label: 'tab.paused', states: ['paused'] },
  { id: 'completed', label: 'tab.completed', states: ['completed'] },
  { id: 'failed', label: 'tab.failed', states: ['failed', 'cancelled'] },
];

const ICONS = {
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 5v14M15 5v14"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M8 5.5v13l11-6.5z"/></svg>',
  cancel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  retry: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12a8 8 0 0 1 13.7-5.7L20 8"/><path d="M20 3v5h-5"/><path d="M20 12a8 8 0 0 1-13.7 5.7L4 16"/><path d="M4 21v-5h5"/></svg>',
  open: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/></svg>',
};

let snapshot: Snapshot | null = null;
let activeTab = 'active';
let selectedJobId: string | null = null;

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element ${id}`);
  return node as T;
}

async function send(message: Record<string, unknown>): Promise<unknown> {
  return chrome.runtime.sendMessage(message);
}

function toast(text: string): void {
  const node = el('toast');
  node.textContent = text;
  node.hidden = false;
  setTimeout(() => {
    node.hidden = true;
  }, 4200);
}

function locale(): 'en' | 'ar' {
  return snapshot?.locale ?? 'en';
}

function tr(key: string): string {
  return t(locale(), key);
}

function fail(reason: string | undefined): void {
  toast(reason ? reasonText(locale(), reason) : tr('error.generic'));
}

function setLabel(id: string, key: string): void {
  const node = document.getElementById(id);
  if (node) node.textContent = tr(key);
}

function localizeStatic(): void {
  const language = locale();
  document.documentElement.lang = language;
  document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
  el('title').textContent = tr('app.title');
  setLabel('tagline', 'tagline');

  const addToggle = el<HTMLButtonElement>('add-url-toggle');
  addToggle.setAttribute('aria-label', tr('action.addUrl'));
  addToggle.title = tr('action.addUrl');
  const refresh = el<HTMLButtonElement>('refresh');
  refresh.setAttribute('aria-label', tr('action.refresh'));
  refresh.title = tr('action.refresh');
  const settings = el<HTMLButtonElement>('settings-toggle');
  settings.setAttribute('aria-label', tr('settings.title'));
  settings.title = tr('settings.title');
  el<HTMLButtonElement>('details-close').setAttribute('aria-label', tr('action.close'));
  el<HTMLButtonElement>('fallbacks-close').setAttribute('aria-label', tr('action.close'));
  el<HTMLButtonElement>('settings-close').setAttribute('aria-label', tr('action.close'));

  setLabel('metric-active-label', 'metric.active');
  setLabel('metric-speed-label', 'metric.speed');
  setLabel('metric-done-label', 'metric.done');

  setLabel('setup-title', 'setup.title');
  setLabel('setup-hint', 'setup.hint');

  el<HTMLInputElement>('add-url').placeholder = tr('addUrl.placeholder');
  el<HTMLInputElement>('add-url').setAttribute('aria-label', tr('details.url'));
  el<HTMLInputElement>('add-url-filename').placeholder = tr('addUrl.filename');
  el<HTMLInputElement>('add-url-filename').setAttribute('aria-label', tr('addUrl.filename'));
  setLabel('add-url-submit', 'action.addUrl');

  setLabel('details-title', 'details.title');
  setLabel('fallbacks-title', 'fallbacks.title');
  setLabel('fallbacks-hint', 'fallbacks.hint');

  setLabel('settings-title', 'settings.title');
  setLabel('settings-group-download', 'settings.groupDownload');
  setLabel('settings-group-network', 'settings.groupNetwork');
  setLabel('settings-group-behavior', 'settings.groupBehavior');
  setLabel('settings-dir-label', 'settings.downloadDir');
  setLabel('settings-connections-label', 'settings.connections');
  setLabel('settings-concurrent-label', 'settings.concurrent');
  setLabel('settings-speed-label', 'settings.speedLimit');
  setLabel('settings-min-size-label', 'settings.minSize');
  setLabel('settings-language-label', 'settings.language');
  setLabel('settings-turbo-label', 'settings.turbo');
  setLabel('settings-turbo-hint', 'settings.turboHint');
  setLabel('settings-exclusions-label', 'settings.exclusions');
  setLabel('settings-notifications-label', 'settings.notifications');
  setLabel('settings-failure-only-label', 'settings.failureOnly');
  setLabel('settings-auto-capture-label', 'settings.autoCapture');
  setLabel('settings-save', 'settings.save');

  setLabel('empty-title', 'empty.title');
  setLabel('empty-hint', 'empty.hint');
}

function statusLabel(status: string): string {
  switch (status) {
    case 'connected':
      return tr('status.connected');
    case 'notInstalled':
      return tr('status.notInstalled');
    case 'versionMismatch':
      return tr('status.versionMismatch');
    case 'disconnected':
      return tr('status.disconnected');
    default:
      return tr('status.checking');
  }
}

function progressFor(jobId: string): ProgressEvent | undefined {
  return snapshot?.progress.find((event) => event.jobId === jobId);
}

function singleConnectionReason(job: JobSummary): string | null {
  if (job.connections !== 1) return null;
  if (!job.rangeSupported) return tr('reason.noRange');
  if (job.validatorKind === 'none' || job.validatorKind === 'weak-etag') {
    return tr('reason.noValidator');
  }
  return tr('reason.userSetting');
}

function renderTabs(): void {
  const jobs = snapshot?.jobs ?? [];
  const nav = el('tabs');
  nav.replaceChildren();
  for (const tab of TABS) {
    const count = jobs.filter((job) => tab.states.includes(job.state)).length;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'segment';
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(activeTab === tab.id));
    button.innerHTML = `<span class="label"></span><span class="count"></span>`;
    button.querySelector('.label')!.textContent = tr(tab.label);
    button.querySelector('.count')!.textContent = String(count);
    button.addEventListener('click', () => {
      activeTab = tab.id;
      render();
    });
    nav.append(button);
  }
}

function addRowAction(
  actions: HTMLElement,
  job: JobSummary,
  icon: string,
  label: string,
  action: string,
  dangerous = false,
): void {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `icon-button icon-button--small ${dangerous ? 'button--danger' : ''}`;
  button.innerHTML = icon;
  button.title = tr(label);
  button.setAttribute('aria-label', tr(label));
  button.addEventListener('click', async (clickEvent) => {
    clickEvent.stopPropagation();
    if ((action === 'delete' || action === 'cancel') && !confirm(`${tr(label)}?`)) return;
    const result = (await send({ type: 'jobs.action', action, jobId: job.jobId })) as
      | { ok?: boolean; reason?: string }
      | undefined;
    if (!result?.ok) fail(result?.reason);
    await refresh();
  });
  actions.append(button);
}

function renderRows(): void {
  const list = el('rows');
  list.replaceChildren();
  const jobs = snapshot?.jobs ?? [];
  const tab = TABS.find((entry) => entry.id === activeTab) ?? DEFAULT_TAB;
  const visible = jobs.filter((job) => tab.states.includes(job.state));
  el('empty').hidden = visible.length > 0;

  for (const job of visible) {
    const event = progressFor(job.jobId);
    const bytes = event?.bytes ?? job.bytesCommitted;
    const total = event?.total ?? job.size;
    const ratio = total && total > 0 ? Math.min(1, bytes / total) : 0;
    const speed = event?.speedBps ?? 0;
    const eta = job.state === 'downloading' ? etaSeconds((total ?? 0) - bytes, speed) : null;

    const row = document.createElement('article');
    row.className = 'download';
    row.dataset.job = job.jobId;
    row.setAttribute('role', 'listitem');
    row.setAttribute('aria-selected', String(selectedJobId === job.jobId));
    row.innerHTML = `
      <span class="download__icon" aria-hidden="true">${ICONS.file}</span>
      <div class="download__body">
        <div class="download__head">
          <span class="download__name" dir="auto"></span>
          <span class="badge"></span>
        </div>
        <div class="progress"><span></span></div>
        <div class="download__facts">
          <span class="fact-percent" dir="ltr"></span>
          <span class="fact-conn" dir="ltr"></span>
          <span class="fact-size" dir="ltr"></span>
          <span class="fact-speed" dir="ltr"></span>
          <span class="fact-eta" dir="ltr"></span>
        </div>
      </div>
      <div class="download__actions"></div>`;

    row.querySelector('.download__name')!.textContent = job.filename;
    const badge = row.querySelector('.badge') as HTMLElement;
    badge.textContent = t(locale(), `state.${job.state}`);
    badge.dataset.state = job.state;

    const progress = row.querySelector('.progress') as HTMLElement;
    progress.classList.add(`progress--${job.state}`);
    (progress.firstElementChild as HTMLElement).style.width = `${(ratio * 100).toFixed(1)}%`;

    const percentNode = row.querySelector('.fact-percent') as HTMLElement;
    if (total && total > 0) percentNode.textContent = `${Math.round(ratio * 100)}%`;
    else percentNode.hidden = true;
    const connNode = row.querySelector('.fact-conn') as HTMLElement;
    if (job.connections > 1) {
      connNode.textContent = `${job.connections}×`;
      connNode.title = tr('details.connections');
    } else {
      connNode.hidden = true;
    }
    row.querySelector('.fact-size')!.textContent = `${formatBytes(bytes)} / ${total ? formatBytes(total) : '—'}`;
    const speedNode = row.querySelector('.fact-speed') as HTMLElement;
    if (speed > 0) speedNode.textContent = formatSpeed(speed);
    else speedNode.hidden = true;
    const etaNode = row.querySelector('.fact-eta') as HTMLElement;
    const etaText = formatEta(eta);
    if (etaText) etaNode.textContent = etaText;
    else etaNode.hidden = true;

    const actions = row.querySelector('.download__actions') as HTMLElement;
    if (['downloading', 'queued', 'retrying', 'prepared'].includes(job.state)) {
      addRowAction(actions, job, ICONS.pause, 'action.pause', 'pause');
      addRowAction(actions, job, ICONS.cancel, 'action.cancel', 'cancel', true);
    }
    if (job.state === 'paused') {
      addRowAction(actions, job, ICONS.play, 'action.resume', 'resume');
      addRowAction(actions, job, ICONS.cancel, 'action.cancel', 'cancel', true);
    }
    if (job.state === 'failed' || job.state === 'cancelled') {
      addRowAction(actions, job, ICONS.retry, 'action.retry', 'retry');
    }
    if (job.state === 'completed') {
      addRowAction(actions, job, ICONS.open, 'action.open', 'open');
      addRowAction(actions, job, ICONS.folder, 'action.show', 'show');
    }
    if (job.lastErrorCode === 'AUTH_REQUIRED' || job.lastErrorCode === 'AUTH_NOT_GRANTED') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button button--small';
      button.textContent = tr('action.allowSiteSession');
      button.addEventListener('click', (clickEvent) => {
        clickEvent.stopPropagation();
        void allowSiteSession(job);
      });
      actions.append(button);
    }
    addRowAction(actions, job, ICONS.trash, 'action.remove', 'remove');

    row.addEventListener('click', () => {
      selectedJobId = job.jobId;
      render();
    });
    list.append(row);
  }
}

/**
 * Requests the site-session permission from this page, which is the frame
 * that received the click: `chrome.permissions.request` needs user activation
 * and always fails in the service worker. The worker then re-checks the grant
 * before reading any cookie.
 */
function requestSiteSession(origin: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    chrome.permissions.request({ permissions: ['cookies'], origins: [`${origin}/*`] }).then(
      (granted) => resolve(granted === true),
      () => resolve(false),
    );
  });
}

async function allowSiteSession(job: JobSummary): Promise<void> {
  const origin = job.origin;
  if (!(await requestSiteSession(origin))) {
    fail('AUTH_NOT_GRANTED');
    return;
  }
  const grant = (await send({ type: 'cookies.grant', url: `${origin}/` })) as
    | { granted?: boolean; pairs?: [string, string][] }
    | undefined;
  if (!grant?.granted) {
    fail('AUTH_NOT_GRANTED');
    return;
  }
  const resumed = (await send({
    type: 'cookies.resume',
    jobId: job.jobId,
    url: `${origin}/`,
    pairs: grant.pairs ?? [],
  })) as { ok?: boolean; reason?: string } | undefined;
  if (!resumed?.ok) fail(resumed?.reason ?? 'AUTH_REQUIRED');
  await refresh();
}

function renderDetails(): void {
  const panel = el('details-panel');
  const details = el('details');
  details.replaceChildren();
  const job = snapshot?.jobs.find((entry) => entry.jobId === selectedJobId);
  if (!job) {
    panel.hidden = true;
    el('details-sub').textContent = '';
    return;
  }
  panel.hidden = false;
  el('details-sub').textContent = job.filename;
  const event = progressFor(job.jobId);
  const rows: [string, string][] = [
    ['details.destination', job.destinationPath],
    ['details.connections', String(job.connections)],
    ['details.validator', job.validatorKind],
    ['details.rangeSupport', job.rangeSupported ? 'yes' : 'no'],
    ['details.resumable', job.resumable ? 'yes' : 'no'],
    ['details.retries', String(job.retryCount)],
    ['details.created', new Date(job.createdAt * 1000).toLocaleString()],
  ];
  if (job.completedAt) rows.push(['details.completed', new Date(job.completedAt * 1000).toLocaleString()]);
  if (job.sha256) rows.push(['details.sha256', job.sha256]);
  if (event?.speedBps) rows.push(['column.speed', formatSpeed(event.speedBps)]);
  const reason = singleConnectionReason(job);
  if (reason) rows.push(['details.singleConnectionReason', reason]);
  if (job.lastErrorCode) rows.push(['details.lastError', reasonText(locale(), job.lastErrorCode)]);
  for (const [key, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = tr(key);
    const dd = document.createElement('dd');
    dd.textContent = value;
    if (key === 'details.destination' || key === 'details.sha256') {
      dd.classList.add('mono');
      dd.setAttribute('dir', 'ltr');
    }
    details.append(dt, dd);
  }
}

function renderSetup(): void {
  const panel = el('setup-panel');
  const status = snapshot?.status ?? 'checking';
  panel.hidden = status === 'connected' || status === 'checking';
  const steps = el('setup-steps');
  steps.replaceChildren();
  for (const key of ['setup.step1', 'setup.step2', 'setup.step3', 'setup.step4']) {
    const item = document.createElement('li');
    item.textContent = tr(key);
    steps.append(item);
  }
}

/**
 * Downloads the browser kept are not downloads of this manager: they get a
 * counter beside the tabs and a sheet of their own, with the localized reason.
 */
function renderFallbacks(): void {
  const fallbacks = snapshot?.fallbacks ?? [];
  const toggle = el<HTMLButtonElement>('fallbacks-toggle');
  toggle.hidden = fallbacks.length === 0;
  toggle.textContent = `${tr('fallbacks.toggle')} · ${fallbacks.length}`;
  if (fallbacks.length === 0) setFallbacksOpen(false);
  const list = el('fallbacks');
  list.replaceChildren();
  for (const fallback of fallbacks.slice(0, 30)) {
    const item = document.createElement('li');
    const url = document.createElement('span');
    url.className = 'mono';
    url.dir = 'ltr';
    url.textContent = fallback.url || fallback.host;
    const reason = document.createElement('span');
    reason.className = 'sub';
    reason.textContent = reasonText(locale(), fallback.reason);
    const timestamp = document.createElement('span');
    timestamp.className = 'sub';
    timestamp.textContent = new Date(fallback.at).toLocaleString(locale());
    item.append(url, reason, timestamp);
    if (fallback.diagnostic) {
      const diagnostic = document.createElement('span');
      diagnostic.className = 'sub';
      diagnostic.textContent = tr(`fallbacks.${fallback.diagnostic}`);
      item.append(diagnostic);
    }
    list.append(item);
  }
}

function renderMetrics(): void {
  const jobs = snapshot?.jobs ?? [];
  // The same set as the Active tab, so the two never disagree.
  const active = jobs.filter((job) => DEFAULT_TAB.states.includes(job.state));
  const connected = snapshot?.status === 'connected';
  el('metric-active').textContent = connected ? String(active.length) : '—';
  const speed = active.reduce((total, job) => total + (progressFor(job.jobId)?.speedBps ?? 0), 0);
  el('metric-speed').textContent = connected && speed > 0 ? formatSpeed(speed) : '—';
  el('metric-done').textContent = String(jobs.filter((job) => job.state === 'completed').length);
  renderSparkline(connected ? speed : 0);
}

// Last ~12 s of total throughput (the dashboard polls every 1.5 s), drawn as an
// area so a burst or a stall is visible at a glance.
const SPARK_POINTS = 8;
const speedSamples: number[] = [];

function renderSparkline(totalSpeed: number): void {
  const canvas = document.getElementById('speed-spark') as HTMLCanvasElement | null;
  if (!canvas) return;
  speedSamples.push(Math.max(0, totalSpeed));
  if (speedSamples.length > SPARK_POINTS) speedSamples.shift();
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const width = Math.max(1, Math.round((canvas.clientWidth || 220) * ratio));
  const height = Math.max(1, Math.round((canvas.clientHeight || 46) * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const context = canvas.getContext('2d');
  if (!context) return;
  context.clearRect(0, 0, width, height);
  if (speedSamples.length < 2) return;
  const max = Math.max(1, ...speedSamples);
  const step = width / (SPARK_POINTS - 1);
  const start = width - (speedSamples.length - 1) * step;
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#86a8ff';
  const line = new Path2D();
  speedSamples.forEach((sample, index) => {
    const x = start + index * step;
    const y = height - (sample / max) * (height - 4) - 1;
    if (index === 0) line.moveTo(x, y);
    else line.lineTo(x, y);
  });
  const area = new Path2D(line);
  area.lineTo(width, height);
  area.lineTo(start, height);
  area.closePath();
  const fill = context.createLinearGradient(0, 0, 0, height);
  fill.addColorStop(0, `${accent}55`);
  fill.addColorStop(1, `${accent}00`);
  context.fillStyle = fill;
  context.fill(area);
  context.strokeStyle = accent;
  context.lineWidth = Math.max(1, 1.5 * ratio);
  context.lineJoin = 'round';
  context.stroke(line);
}

function fillSettings(settings: ExtensionSettings): void {
  el<HTMLInputElement>('settings-dir').value = settings.downloadDir;
  el<HTMLSelectElement>('settings-connections').value = String(settings.perFileConnections);
  el<HTMLInputElement>('settings-concurrent').value = String(settings.maxConcurrentDownloads);
  el<HTMLInputElement>('settings-speed').value =
    settings.perDownloadSpeedLimitBps ? String(Math.round(settings.perDownloadSpeedLimitBps / 1024)) : '';
  el<HTMLInputElement>('settings-min-size').value = String(
    Math.round(settings.multiConnectionThresholdBytes / (1024 * 1024)),
  );
  el<HTMLSelectElement>('settings-language').value = settings.language;
  el<HTMLTextAreaElement>('settings-exclusions').value = settings.exclusions.join('\n');
  el<HTMLInputElement>('settings-notifications').checked = settings.notifications;
  el<HTMLInputElement>('settings-failure-only').checked = settings.notificationsOnFailureOnly;
  el<HTMLInputElement>('settings-auto-capture').checked = settings.autoCapture;
}

function render(): void {
  localizeStatic();
  const status = snapshot?.status ?? 'checking';
  const pill = el('engine-status');
  pill.dataset.status = status;
  el('engine-status-text').textContent = statusLabel(status);
  el('engine-version').textContent = snapshot?.engineVersion ? `v${snapshot.engineVersion}` : '';
  renderMetrics();
  renderTabs();
  renderRows();
  renderDetails();
  renderSetup();
  renderFallbacks();
  if (snapshot && el('settings-panel').hidden) fillSettings(snapshot.settings);
}

async function refresh(): Promise<void> {
  const next = (await send({ type: 'state.status' })) as Snapshot | undefined;
  if (!next) return;
  snapshot = next;
  render();
}

function setSettingsOpen(open: boolean): void {
  // The panel opens immediately; the values refresh in the background so the
  // folder is never blank (it may just have been adopted from the engine).
  if (open && selectedJobId) {
    selectedJobId = null;
    renderDetails();
  }
  el('settings-panel').hidden = !open;
  el('settings-scrim').hidden = !open;
  el('settings-toggle').setAttribute('aria-expanded', String(open));
  if (!open) return;
  el<HTMLInputElement>('settings-dir').focus();
  void send({ type: 'state.status' }).then((next) => {
    if (!next) return;
    snapshot = next as Snapshot;
    if (el('settings-panel').hidden) return;
    // Never overwrite a field the user has already started editing.
    const active = document.activeElement;
    if (active && el('settings-form').contains(active)) return;
    fillSettings(snapshot.settings);
  });
}

function setFallbacksOpen(open: boolean): void {
  el('fallbacks-panel').hidden = !open;
  el('fallbacks-toggle').setAttribute('aria-expanded', String(open));
}

function setAddOpen(open: boolean): void {
  el('add-url-form').hidden = !open;
  el('add-url-toggle').setAttribute('aria-expanded', String(open));
  if (open) el<HTMLInputElement>('add-url').focus();
}

el('refresh').addEventListener('click', () => void refresh());
el('settings-toggle').addEventListener('click', () => void setSettingsOpen(el('settings-panel').hidden));
el('settings-close').addEventListener('click', () => setSettingsOpen(false));
el('settings-scrim').addEventListener('click', () => setSettingsOpen(false));
el('add-url-toggle').addEventListener('click', () => setAddOpen(el('add-url-form').hidden));
el('fallbacks-toggle').addEventListener('click', () =>
  setFallbacksOpen(el('fallbacks-panel').hidden),
);
el('fallbacks-close').addEventListener('click', () => setFallbacksOpen(false));
el('details-close').addEventListener('click', () => {
  selectedJobId = null;
  renderDetails();
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!el('settings-panel').hidden) setSettingsOpen(false);
  else if (!el('fallbacks-panel').hidden) setFallbacksOpen(false);
  else if (!el('details-panel').hidden) {
    selectedJobId = null;
    renderDetails();
  }
});

el<HTMLFormElement>('add-url-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const url = el<HTMLInputElement>('add-url').value.trim();
  const filename = el<HTMLInputElement>('add-url-filename').value.trim();
  const result = (await send({ type: 'add.url', url, filename: filename || undefined })) as
    | { ok?: boolean; reason?: string; needsEngine?: boolean }
    | undefined;
  const output = el('add-url-result');
  if (result?.ok) {
    output.textContent = tr('addUrl.saved');
    el<HTMLInputElement>('add-url').value = '';
    el<HTMLInputElement>('add-url-filename').value = '';
    await refresh();
    return;
  }
  output.textContent = result?.reason ? reasonText(locale(), result.reason) : tr('error.generic');
});

el<HTMLFormElement>('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const current = snapshot?.settings;
  if (!current) return;
  const speedKb = Number(el<HTMLInputElement>('settings-speed').value);
  const minSizeMb = Number(el<HTMLInputElement>('settings-min-size').value);
  const next: ExtensionSettings = {
    ...current,
    downloadDir: el<HTMLInputElement>('settings-dir').value.trim(),
    perFileConnections: Number(el<HTMLSelectElement>('settings-connections').value),
    maxConcurrentDownloads: Number(el<HTMLInputElement>('settings-concurrent').value),
    perDownloadSpeedLimitBps: Number.isFinite(speedKb) && speedKb > 0 ? Math.round(speedKb * 1024) : null,
    globalSpeedLimitBps: current.globalSpeedLimitBps,
    multiConnectionThresholdBytes:
      Number.isFinite(minSizeMb) && minSizeMb >= 8
        ? Math.round(minSizeMb * 1024 * 1024)
        : current.multiConnectionThresholdBytes,
    language: el<HTMLSelectElement>('settings-language').value as ExtensionSettings['language'],
    exclusions: el<HTMLTextAreaElement>('settings-exclusions')
      .value.split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
    notifications: el<HTMLInputElement>('settings-notifications').checked,
    notificationsOnFailureOnly: el<HTMLInputElement>('settings-failure-only').checked,
    autoCapture: el<HTMLInputElement>('settings-auto-capture').checked,
  };
  const result = (await send({ type: 'settings.save', settings: next })) as
    | { settings?: ExtensionSettings; adjustments?: string[] }
    | undefined;
  await refresh();
  // After the refresh, so a language change already shows the new language.
  el('settings-result').textContent =
    result?.adjustments && result.adjustments.length > 0 ? tr('settings.adjusted') : tr('settings.saved');
});

/**
 * Asks for the site access in this page, which is the frame that received
 * the click. The manifest declares the origins already, so a new install can
 * take over downloads without a prompt per download; this call then resolves
 * immediately. It stays for a build where the permission is optional, for
 * which `chrome.permissions.request` requires user activation in the calling
 * frame. The timeout covers an environment where no prompt can be shown: the
 * promise never settles there, and the checkbox must not look enabled.
 */
function requestAutoCapturePermission(timeoutMs = 20_000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    chrome.permissions
      .request({ permissions: ['webRequest'], origins: ['http://*/*', 'https://*/*'] })
      .then(
        (granted) => {
          clearTimeout(timer);
          resolve(granted);
        },
        () => {
          clearTimeout(timer);
          resolve(false);
        },
      );
  });
}

el<HTMLInputElement>('settings-auto-capture').addEventListener('change', async (event) => {
  const box = event.target as HTMLInputElement;
  if (!box.checked) {
    await send({ type: 'autoCapture.set', enabled: false });
    await refresh();
    return;
  }
  const granted = await requestAutoCapturePermission();
  if (!granted) {
    box.checked = false;
    toast(tr('popup.autoCaptureNeedsPermission'));
    return;
  }
  const result = (await send({ type: 'autoCapture.set', enabled: true })) as
    | { watching?: boolean }
    | undefined;
  if (!result?.watching) {
    box.checked = false;
    toast(tr('popup.autoCaptureNeedsPermission'));
  }
  await refresh();
});

el('settings-turbo').addEventListener('click', () => {
  // One click for the maximum the engine allows: every socket, every job and
  // no artificial limit. The save goes through the normal clamped path.
  el<HTMLSelectElement>('settings-connections').value = '16';
  el<HTMLInputElement>('settings-concurrent').value = '6';
  el<HTMLInputElement>('settings-min-size').value = '8';
  el<HTMLInputElement>('settings-speed').value = '';
  toast(tr('settings.turboApplied'));
  el<HTMLFormElement>('settings-form').requestSubmit();
});

/**
 * Pointer-driven 3D tilt on the metric cards. Purely decorative: it is wired
 * only for a real fine pointer and is skipped when the user asked for reduced
 * motion, so nothing depends on it.
 */
function wireTilt(): void {
  if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  const reduced = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const card of Array.from(document.querySelectorAll<HTMLElement>('.metric'))) {
    card.addEventListener('pointermove', (event: PointerEvent) => {
      if (reduced()) return;
      const rect = card.getBoundingClientRect();
      const x = (event.clientX - rect.left) / rect.width;
      const y = (event.clientY - rect.top) / rect.height;
      card.style.setProperty('--tilt-x', `${(0.5 - y) * 7}deg`);
      card.style.setProperty('--tilt-y', `${(x - 0.5) * 9}deg`);
      card.style.setProperty('--sheen-x', `${x * 100}%`);
      card.style.setProperty('--sheen-y', `${y * 100}%`);
    });
    card.addEventListener('pointerleave', () => {
      card.style.removeProperty('--tilt-x');
      card.style.removeProperty('--tilt-y');
    });
  }
}

async function takePendingAdd(): Promise<void> {
  const pending = (await send({ type: 'pendingAdd.take' })) as { url?: string | null } | undefined;
  if (pending?.url) {
    setAddOpen(true);
    el<HTMLInputElement>('add-url').value = pending.url;
    el<HTMLInputElement>('add-url').focus();
  }
}

wireTilt();
void refresh().then(takePendingAdd);
setInterval(() => void refresh(), 1500);
