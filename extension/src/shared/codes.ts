// Structured reason codes, mirrored from the engine (PRD 13).
//
// A code is stable and machine-readable; the UI maps it to a localized
// message. Free-form error text is never shown to the user, and no code ever
// contains a URL, a query string or a cookie.

export const REASON_CODES = [
  'CAPTURE_NO_PERMISSION',
  'CAPTURE_METHOD_UNKNOWN',
  'CAPTURE_AMBIGUOUS_REQUEST_MATCH',
  'CAPTURE_INCOGNITO_SKIPPED',
  'CAPTURE_DANGER_SKIPPED',
  'ENGINE_NOT_CONNECTED',
  'RANGE_UNSUPPORTED',
  'RANGE_RESPONSE_INVALID',
  'VALIDATOR_MISSING',
  'RESOURCE_CHANGED',
  'AUTH_REQUIRED',
  'AUTH_NOT_GRANTED',
  'REDIRECT_CROSS_ORIGIN',
  'SSRF_BLOCKED',
  'SERVER_RATE_LIMITED',
  'NETWORK_OFFLINE',
  'DISK_FULL',
  'FILE_ACCESS_DENIED',
  'HANDOFF_ROLLBACK',
  'URL_REJECTED',
  'PATH_REJECTED',
  'HTTP_STATUS',
  'PROTOCOL_INVALID',
] as const;

export type ReasonCode = (typeof REASON_CODES)[number];

export function isReasonCode(value: unknown): value is ReasonCode {
  return typeof value === 'string' && (REASON_CODES as readonly string[]).includes(value);
}

/** Codes that mean "the browser keeps this download", with no user action. */
export const BROWSER_ONLY_CODES: ReasonCode[] = [
  'CAPTURE_NO_PERMISSION',
  'CAPTURE_METHOD_UNKNOWN',
  'CAPTURE_AMBIGUOUS_REQUEST_MATCH',
  'CAPTURE_INCOGNITO_SKIPPED',
  'CAPTURE_DANGER_SKIPPED',
  'RANGE_UNSUPPORTED',
  'VALIDATOR_MISSING',
  'SSRF_BLOCKED',
  'URL_REJECTED',
];

/** Codes that need the user to do something (sign in, free space, retry). */
export const USER_ACTION_CODES: ReasonCode[] = [
  'AUTH_REQUIRED',
  'AUTH_NOT_GRANTED',
  'DISK_FULL',
  'FILE_ACCESS_DENIED',
  'NETWORK_OFFLINE',
  'SERVER_RATE_LIMITED',
];
