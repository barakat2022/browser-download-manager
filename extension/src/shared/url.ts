// Which browser downloads the extension may hand off, and URL helpers
// (PRD 5, 6.1, EXT-006).
//
// `automaticEligibility` is deliberately conservative: anything uncertain
// keeps the download in the browser, with a precise reason code.

import type { ReasonCode } from './codes.js';

export interface DownloadFacts {
  url: string;
  finalUrl?: string;
  danger?: string;
  incognito?: boolean;
  byExtensionId?: string;
  state?: string;
  error?: string;
  /** Observed GET requests matching this URL recently (duplicates allowed). */
  getMatchCount?: number;
  /** Whether any body-carrying request (POST/PUT/PATCH/DELETE) used this URL. */
  sawPost?: boolean;
  /** Whether the extension itself created this item as a fallback. */
  createdByExtension?: boolean;
}

export type Eligible = { ok: true } | { ok: false; reason: ReasonCode };

/** Danger states after which a download may be taken over (EXT-006). */
export const SAFE_DANGER_STATES = ['safe', 'deepScannedSafe'];

export function schemeOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol.replace(':', '');
  } catch {
    return null;
  }
}

export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** A URL safe to show in a list: no query string, no fragment. */
export function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const port = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${parsed.hostname}${port}${parsed.pathname}`;
  } catch {
    return '';
  }
}

export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** `true` when `host` is excluded, exactly or through a `*.host` entry. */
export function isExcluded(url: string, exclusions: readonly string[]): boolean {
  const host = hostOf(url);
  if (!host || exclusions.length === 0) return false;
  return exclusions.some((excluded) => {
    if (!excluded) return false;
    if (excluded.startsWith('*.')) {
      const suffix = excluded.slice(2);
      return host === suffix || host.endsWith(`.${suffix}`);
    }
    return host === excluded;
  });
}

/**
 * Decides whether an automatic handoff may start.
 *
 * Every rejection carries the reason code the dashboard shows. An observed
 * body-carrying method (POST/PUT/PATCH/DELETE) is a rejection, because the
 * engine can only replay a GET. Zero observations is *not* a rejection: the
 * request may have been served from cache (save image as), made long before
 * the correlation window, or lost to a service-worker restart. Those
 * unverified downloads are flagged to the engine, whose probe is the
 * backstop (known size required; HTML answers refused).
 */
export function automaticEligibility(
  facts: DownloadFacts,
  options: {
    autoCapture: boolean;
    engineConnected: boolean;
    exclusions: readonly string[];
    extensionId?: string;
  },
): Eligible {
  const url = facts.finalUrl ?? facts.url;

  if (!options.engineConnected) return { ok: false, reason: 'ENGINE_NOT_CONNECTED' };
  if (!options.autoCapture) return { ok: false, reason: 'CAPTURE_NO_PERMISSION' };
  // The caller already filters downloads created by this extension. Other
  // extensions may legitimately start a direct HTTP download; treating every
  // byExtensionId as unsafe caused false CAPTURE_METHOD_UNKNOWN fallbacks.
  if (
    facts.createdByExtension ||
    (options.extensionId !== undefined && facts.byExtensionId === options.extensionId)
  ) {
    return { ok: false, reason: 'CAPTURE_METHOD_UNKNOWN' };
  }
  if (facts.incognito === true) return { ok: false, reason: 'CAPTURE_INCOGNITO_SKIPPED' };

  const danger = facts.danger;
  if (danger !== undefined && !SAFE_DANGER_STATES.includes(danger)) {
    return { ok: false, reason: 'CAPTURE_DANGER_SKIPPED' };
  }

  const scheme = schemeOf(url);
  if (scheme !== 'http' && scheme !== 'https') {
    return { ok: false, reason: 'URL_REJECTED' };
  }
  if (isExcluded(url, options.exclusions)) {
    return { ok: false, reason: 'CAPTURE_NO_PERMISSION' };
  }
  if (facts.sawPost) return { ok: false, reason: 'CAPTURE_METHOD_UNKNOWN' };
  // Duplicate identical GET observations (browser retries, link pre-scans)
  // still prove the method was GET, so they do not block the handoff. The
  // per-download handoff key downstream prevents any double download.
  return { ok: true };
}

/** Manual downloads only need a direct HTTP(S) URL. */
export function manualEligibility(url: string): Eligible {
  const scheme = schemeOf(url);
  if (scheme !== 'http' && scheme !== 'https') {
    return { ok: false, reason: 'URL_REJECTED' };
  }
  return { ok: true };
}

/** A best-effort filename from a URL path, for the paste-URL preview. */
export function suggestedFilename(url: string): string {
  try {
    const parsed = new URL(url);
    const segment = parsed.pathname.split('/').filter(Boolean).pop();
    if (!segment) return 'download';
    return decodeURIComponent(segment);
  } catch {
    return 'download';
  }
}
