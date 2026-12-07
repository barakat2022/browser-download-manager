// Popup (PRD 11.2). Every number comes from the engine through the service
// worker; nothing here is simulated, and an unknown value shows a dash.

import { formatBytes, formatSpeed, t } from '../shared/i18n.js';
import type { JobSummary, ProgressEvent } from '../shared/protocol.js';
import type { ExtensionSettings } from '../shared/settings.js';

interface StateSnapshot {
  status: string;
  settings: ExtensionSettings;
  locale: 'en' | 'ar';
  jobs: JobSummary[];
  browserItems: JobSummary[];
  progress: ProgressEvent[];
  autoCapture: boolean;
}

const activeStates = ['prepared', 'queued', 'downloading', 'waiting_network', 'retrying', 'paused', 'finalizing'];

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element ${id}`);
  return node as T;
}

function applyLocale(locale: 'en' | 'ar'): void {
  document.documentElement.lang = locale;
  document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
  el('title').textContent = t(locale, 'app.title');
  el('label-active').textContent = t(locale, 'popup.active');
  el('label-speed').textContent = t(locale, 'popup.totalSpeed');
  el('open-dashboard').textContent = t(locale, 'popup.openDashboard');
  el('quick-add-button').textContent = t(locale, 'action.add');
  el<HTMLInputElement>('quick-url').placeholder = t(locale, 'addUrl.placeholder');
  el('popup-empty-text').textContent = t(locale, 'empty.hint');
}

function statusLabel(locale: 'en' | 'ar', status: string): string {
  switch (status) {
    case 'connected':
      return t(locale, 'status.connected');
    case 'notInstalled':
      return t(locale, 'status.notInstalled');
    case 'versionMismatch':
      return t(locale, 'status.versionMismatch');
    case 'disconnected':
      return t(locale, 'status.disconnected');
    default:
      return t(locale, 'status.checking');
  }
}

function render(snapshot: StateSnapshot): void {
  applyLocale(snapshot.locale);
  const statusNode = el('engine-status');
  statusNode.dataset.status = snapshot.status;
  el('engine-status-text').textContent = statusLabel(snapshot.locale, snapshot.status);

  const jobs = snapshot.jobs.filter((job) => activeStates.includes(job.state));
  el('active-count').textContent = snapshot.status === 'connected' ? String(jobs.length) : '—';

  const progressById = new Map(snapshot.progress.map((event) => [event.jobId, event]));
  const speed = jobs.reduce((total, job) => total + (progressById.get(job.jobId)?.speedBps ?? 0), 0);
  // Technical strings stay LTR inside an RTL popup, otherwise the bidi
  // algorithm moves the unit in front of the number.
  el('total-speed').textContent = snapshot.status === 'connected' ? formatSpeed(speed) : '—';
  el('total-speed').setAttribute('dir', 'ltr');
  el('active-count').setAttribute('dir', 'ltr');

  const list = el<HTMLUListElement>('top-jobs');
  list.replaceChildren();
  for (const job of jobs.slice(0, 3)) {
    const event = progressById.get(job.jobId);
    const bytes = event?.bytes ?? job.bytesCommitted;
    const total = event?.total ?? job.size;
    const ratio = total && total > 0 ? Math.min(1, bytes / total) : 0;
    const item = document.createElement('li');
    item.innerHTML = `
      <span class="name mono"></span>
      <div class="meter"><span></span></div>
      <span class="sub"></span>`;
    const name = item.querySelector('.name')!;
    name.textContent = job.filename;
    name.setAttribute('dir', 'auto');
    const bar = item.querySelector<HTMLElement>('.meter > span');
    if (bar) bar.style.width = `${(ratio * 100).toFixed(1)}%`;
    const sub = item.querySelector('.sub')!;
    sub.textContent = `${formatBytes(bytes)} / ${total ? formatBytes(total) : '—'} · ${formatSpeed(event?.speedBps)}`;
    sub.setAttribute('dir', 'ltr');
    list.append(item);
  }
  el('empty').hidden = jobs.length > 0;

  const notice = el('auto-capture-notice');
  notice.hidden = snapshot.autoCapture;
  notice.textContent = t(snapshot.locale, 'popup.autoCaptureOff');

  const disconnected = el('disconnected-notice');
  disconnected.hidden = snapshot.status === 'connected';
  disconnected.textContent =
    snapshot.status === 'notInstalled'
      ? t(snapshot.locale, 'error.engineMissing')
      : t(snapshot.locale, 'error.notConnected');
}

async function send(message: Record<string, unknown>): Promise<unknown> {
  return chrome.runtime.sendMessage(message);
}

async function refresh(): Promise<void> {
  const snapshot = (await send({ type: 'state.status' })) as StateSnapshot | undefined;
  if (snapshot) render(snapshot);
}

el('open-dashboard').addEventListener('click', () => {
  void chrome.runtime.openOptionsPage();
});

el<HTMLFormElement>('quick-add').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = el<HTMLInputElement>('quick-url');
  const url = input.value.trim();
  if (!url) return;
  const result = (await send({ type: 'add.url', url })) as { ok?: boolean; needsEngine?: boolean; reason?: string } | undefined;
  if (result?.ok) {
    input.value = '';
    await refresh();
    return;
  }
  if (result?.needsEngine) {
    // The engine is required for a managed download; say so instead of
    // pretending the download started.
    const notice = el('disconnected-notice');
    notice.hidden = false;
    notice.textContent = t(document.documentElement.lang === 'ar' ? 'ar' : 'en', 'error.notConnected');
  }
});

void refresh();
setInterval(() => void refresh(), 1000);
