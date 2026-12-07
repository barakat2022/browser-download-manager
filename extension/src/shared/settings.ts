// Extension settings (PRD UI-009).
//
// Both engine and extension clamp independently: the engine never trusts a
// settings message from the extension, and the extension never shows a value
// it would not send.

export const CONNECTION_CHOICES = [1, 2, 4, 6, 8, 10, 12, 16] as const;
export const MIN_SEGMENT_BYTES = 2 * 1024 * 1024;
/** The user-facing floor for "start segmented downloads at". */
export const MIN_MULTI_CONNECTION_THRESHOLD_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MULTI_CONNECTION_THRESHOLD_BYTES = 16 * 1024 * 1024;
export const MIN_BUFFER_BYTES = 64 * 1024;
export const MAX_BUFFER_BYTES = 256 * 1024;
export const MAX_CONCURRENT_DOWNLOADS = 6;

export type Locale = 'en' | 'ar' | 'system';

export interface ExtensionSettings {
  /** Engine settings (mirrored with the engine's camelCase names). */
  downloadDir: string;
  perFileConnections: number;
  maxConcurrentDownloads: number;
  globalSpeedLimitBps: number | null;
  perDownloadSpeedLimitBps: number | null;
  multiConnectionThresholdBytes: number;
  targetSegmentBytes: number;
  maxRetries: number;
  readBufferBytes: number;
  allowPrivateNetworkManual: boolean;
  /** Extension settings. */
  autoCapture: boolean;
  notifications: boolean;
  language: Locale;
  notificationsOnFailureOnly: boolean;
  /** Hosts that always stay in the browser. */
  exclusions: string[];
  /** Origins where the user allowed reading cookies, one entry per origin. */
  cookieGrants: string[];
}

export function defaultSettings(downloadDir: string): ExtensionSettings {
  return {
    downloadDir,
    perFileConnections: 8,
    maxConcurrentDownloads: 3,
    globalSpeedLimitBps: null,
    perDownloadSpeedLimitBps: null,
    multiConnectionThresholdBytes: DEFAULT_MULTI_CONNECTION_THRESHOLD_BYTES,
    targetSegmentBytes: MIN_SEGMENT_BYTES,
    maxRetries: 5,
    readBufferBytes: 128 * 1024,
    allowPrivateNetworkManual: false,
    // Eligible browser downloads are taken over from the first run: the
    // required host access means Chrome asks once at install, never per
    // download, so the user never has to paste a link.
    autoCapture: true,
    notifications: true,
    notificationsOnFailureOnly: false,
    language: 'system',
    exclusions: [],
    cookieGrants: [],
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function nullableLimit(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.round(parsed);
}

/** Normalizes a host name for the exclusion list. */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\*?\./, '').replace(/\.$/, '');
}

export interface SanitizedSettings {
  settings: ExtensionSettings;
  adjustments: string[];
}

/** Clamps untrusted settings (from storage or the dashboard) into safe ranges. */
export function sanitizeSettings(input: Partial<ExtensionSettings>, fallbackDir: string): SanitizedSettings {
  const base = defaultSettings(fallbackDir);
  const adjustments: string[] = [];
  const settings: ExtensionSettings = { ...base, ...input } as ExtensionSettings;

  if (!CONNECTION_CHOICES.includes(settings.perFileConnections as (typeof CONNECTION_CHOICES)[number])) {
    adjustments.push('perFileConnections');
    settings.perFileConnections = 4;
  }
  const concurrent = clampInt(settings.maxConcurrentDownloads, 1, MAX_CONCURRENT_DOWNLOADS, 3);
  if (concurrent !== settings.maxConcurrentDownloads) adjustments.push('maxConcurrentDownloads');
  settings.maxConcurrentDownloads = concurrent;

  if (settings.targetSegmentBytes < MIN_SEGMENT_BYTES) {
    adjustments.push('targetSegmentBytes');
    settings.targetSegmentBytes = MIN_SEGMENT_BYTES;
  }
  if (settings.multiConnectionThresholdBytes < MIN_MULTI_CONNECTION_THRESHOLD_BYTES) {
    adjustments.push('multiConnectionThresholdBytes');
    settings.multiConnectionThresholdBytes = MIN_MULTI_CONNECTION_THRESHOLD_BYTES;
  }
  const buffer = clampInt(settings.readBufferBytes, MIN_BUFFER_BYTES, MAX_BUFFER_BYTES, 128 * 1024);
  if (buffer !== settings.readBufferBytes) adjustments.push('readBufferBytes');
  settings.readBufferBytes = buffer;

  settings.maxRetries = clampInt(settings.maxRetries, 0, 10, 5);
  settings.globalSpeedLimitBps = nullableLimit(settings.globalSpeedLimitBps);
  settings.perDownloadSpeedLimitBps = nullableLimit(settings.perDownloadSpeedLimitBps);

  if (typeof settings.downloadDir !== 'string' || settings.downloadDir.trim() === '') {
    adjustments.push('downloadDir');
    settings.downloadDir = fallbackDir;
  }
  if (settings.language !== 'en' && settings.language !== 'ar') settings.language = 'system';
  settings.autoCapture = settings.autoCapture === true;
  settings.notifications = settings.notifications !== false;
  settings.notificationsOnFailureOnly = settings.notificationsOnFailureOnly === true;
  settings.allowPrivateNetworkManual = settings.allowPrivateNetworkManual === true;

  const exclusions = Array.isArray(settings.exclusions) ? settings.exclusions : [];
  settings.exclusions = [...new Set(exclusions.filter((h): h is string => typeof h === 'string').map(normalizeHost).filter(Boolean))];
  const grants = Array.isArray(settings.cookieGrants) ? settings.cookieGrants : [];
  settings.cookieGrants = [...new Set(grants.filter((o): o is string => typeof o === 'string'))];

  return { settings, adjustments };
}

/** The subset the engine accepts, in the engine's payload shape. */
export function engineSettings(settings: ExtensionSettings): Record<string, unknown> {
  return {
    downloadDir: settings.downloadDir,
    perFileConnections: settings.perFileConnections,
    maxConcurrentDownloads: settings.maxConcurrentDownloads,
    globalSpeedLimitBps: settings.globalSpeedLimitBps,
    perDownloadSpeedLimitBps: settings.perDownloadSpeedLimitBps,
    multiConnectionThresholdBytes: settings.multiConnectionThresholdBytes,
    targetSegmentBytes: settings.targetSegmentBytes,
    maxRetries: settings.maxRetries,
    readBufferBytes: settings.readBufferBytes,
    allowPrivateNetworkManual: settings.allowPrivateNetworkManual,
  };
}

/** Resolves the UI language, following the browser when set to `system`. */
export function resolveLocale(setting: Locale, browserLanguage: string): 'en' | 'ar' {
  if (setting === 'en' || setting === 'ar') return setting;
  return browserLanguage.toLowerCase().startsWith('ar') ? 'ar' : 'en';
}
