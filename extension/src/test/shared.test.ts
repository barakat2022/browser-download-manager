import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { dirFor, etaSeconds, formatBytes, formatEta, formatSpeed } from '../shared/i18n.js';
import { envelope, parseEnvelope, PROTOCOL_VERSION } from '../shared/protocol.js';
import {
  defaultSettings,
  engineSettings,
  normalizeHost,
  resolveLocale,
  sanitizeSettings,
  MIN_SEGMENT_BYTES,
} from '../shared/settings.js';
import {
  automaticEligibility,
  displayUrl,
  isExcluded,
  manualEligibility,
  suggestedFilename,
  type DownloadFacts,
} from '../shared/url.js';

test('automatic capture is on by default', () => {
  // The site access is a required permission, so a new install takes over
  // eligible browser downloads without the user pasting a link.
  assert.equal(defaultSettings('C:/Downloads').autoCapture, true);
});

test('settings are clamped into safe ranges', () => {
  const { settings, adjustments } = sanitizeSettings(
    { perFileConnections: 5, maxConcurrentDownloads: 99, targetSegmentBytes: 1024, readBufferBytes: 12 },
    'C:/Downloads',
  );
  assert.equal(settings.perFileConnections, 4);
  assert.equal(settings.maxConcurrentDownloads, 6);
  assert.equal(settings.targetSegmentBytes, MIN_SEGMENT_BYTES);
  assert.equal(settings.readBufferBytes, 64 * 1024);
  assert.ok(adjustments.includes('perFileConnections'));
});

test('exclusions are normalized and de-duplicated', () => {
  const { settings } = sanitizeSettings(
    { exclusions: ['Example.COM', '*.example.com', ' example.com ', ''] },
    'C:/Downloads',
  );
  assert.deepEqual(settings.exclusions, ['example.com']);
  assert.equal(normalizeHost('*.foo.bar'), 'foo.bar');
});

test('engine settings use the engine field names only', () => {
  const payload = engineSettings(defaultSettings('C:/Downloads'));
  assert.ok('perFileConnections' in payload);
  assert.ok('autoCapture' in payload === false);
  assert.ok('exclusions' in payload === false);
});

test('locale resolution follows the browser when set to system', () => {
  assert.equal(resolveLocale('system', 'ar-EG'), 'ar');
  assert.equal(resolveLocale('system', 'en-US'), 'en');
  assert.equal(resolveLocale('ar', 'en-US'), 'ar');
  assert.equal(dirFor('ar'), 'rtl');
  assert.equal(dirFor('en'), 'ltr');
});

const baseFacts = { url: 'https://example.com/a.zip', getMatchCount: 1, danger: 'safe', incognito: false };
const baseOptions = {
  autoCapture: true,
  engineConnected: true,
  exclusions: [] as string[],
  extensionId: 'self',
};

test('a uniquely matched safe GET is eligible', () => {
  assert.deepEqual(automaticEligibility(baseFacts, baseOptions), { ok: true });
});

test('duplicate identical GET observations still prove a safe GET', () => {
  // Browsers retry requests and pre-scan links: repetitions of the same GET
  // are not ambiguity about the method, so capture must not be blocked.
  assert.deepEqual(
    automaticEligibility({ ...baseFacts, getMatchCount: 3 }, baseOptions),
    { ok: true },
  );
});

test('unobserved downloads are eligible; the engine probe is the backstop', () => {
  // Cache-served saves and requests older than the correlation window leave
  // zero observations. They must not be rejected here: the engine refuses
  // unknown sizes and HTML answers for unverified handoffs, and only then
  // is the browser item cancelled.
  assert.deepEqual(
    automaticEligibility({ ...baseFacts, getMatchCount: 0 }, baseOptions),
    { ok: true },
  );
});

test('every uncertain case stays in the browser', () => {
  const cases: [Partial<DownloadFacts>, Partial<typeof baseOptions>, string][] = [
    [{}, { engineConnected: false }, 'ENGINE_NOT_CONNECTED'],
    [{}, { autoCapture: false }, 'CAPTURE_NO_PERMISSION'],
    [{ incognito: true }, {}, 'CAPTURE_INCOGNITO_SKIPPED'],
    [{ danger: 'dangerous' }, {}, 'CAPTURE_DANGER_SKIPPED'],
    [{ danger: 'accepted' }, {}, 'CAPTURE_DANGER_SKIPPED'],
    [{ url: 'blob:https://example.com/x' }, {}, 'URL_REJECTED'],
    [{ url: 'data:text/plain,hi' }, {}, 'URL_REJECTED'],
    [{ sawPost: true }, {}, 'CAPTURE_METHOD_UNKNOWN'],
    [{ createdByExtension: true }, {}, 'CAPTURE_METHOD_UNKNOWN'],
    [{ url: 'https://excluded.example/x' }, { exclusions: ['excluded.example'] }, 'CAPTURE_NO_PERMISSION'],
    [{ byExtensionId: 'self' }, {}, 'CAPTURE_METHOD_UNKNOWN'],
  ];
  for (const [facts, options, reason] of cases) {
    const result = automaticEligibility({ ...baseFacts, ...facts }, { ...baseOptions, ...options });
    assert.deepEqual(result, { ok: false, reason }, JSON.stringify({ facts, options }));
  }
});

test('downloads started by another extension are eligible when their URL is safe', () => {
  assert.deepEqual(
    automaticEligibility({ ...baseFacts, byExtensionId: 'another-extension' }, baseOptions),
    { ok: true },
  );
});

test('deep scanned safe downloads are allowed', () => {
  const result = automaticEligibility({ ...baseFacts, danger: 'deepScannedSafe' }, baseOptions);
  deepEqualOk(result);
});

function deepEqualOk(result: { ok: boolean }): void {
  assert.equal(result.ok, true);
}

test('manual mode only needs a direct http link', () => {
  assert.deepEqual(manualEligibility('https://example.com/a.zip'), { ok: true });
  assert.deepEqual(manualEligibility('ftp://example.com/a.zip'), { ok: false, reason: 'URL_REJECTED' });
});

test('exclusions match a host and its subdomains only when wildcarded', () => {
  assert.ok(isExcluded('https://example.com/a', ['example.com']));
  assert.ok(!isExcluded('https://sub.example.com/a', ['example.com']));
  assert.ok(isExcluded('https://sub.example.com/a', ['*.example.com']));
  assert.ok(!isExcluded('https://notexample.com/a', ['example.com']));
});

test('displayed URLs never include the query string', () => {
  assert.equal(displayUrl('https://example.com/a.zip?token=secret#x'), 'https://example.com/a.zip');
  assert.ok(!displayUrl('https://example.com/a?token=secret').includes('secret'));
});

test('a filename is suggested from the path', () => {
  assert.equal(suggestedFilename('https://example.com/files/report%20final.pdf?x=1'), 'report final.pdf');
  assert.equal(suggestedFilename('https://example.com/'), 'download');
});

test('protocol envelopes are validated', () => {
  assert.equal(parseEnvelope(envelope('hello', 1, {}))?.type, 'hello');
  assert.equal(parseEnvelope({ ...envelope('hello', 1, {}), protocol_version: 99 }), null);
  assert.equal(parseEnvelope({ ...envelope('hello', 1, {}), type: 'download.evil' }), null);
  assert.equal(parseEnvelope({ protocol_version: PROTOCOL_VERSION, request_id: 1 }), null);
  assert.equal(parseEnvelope('not an object'), null);
  assert.equal(parseEnvelope(null), null);
});

test('sizes and speeds format with latin digits', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatSpeed(0), '—');
  assert.equal(formatSpeed(2048), '2.0 KB/s');
});

test('an unknown ETA is never invented', () => {
  assert.equal(formatEta(null), null);
  assert.equal(formatEta(0), null);
  assert.equal(etaSeconds(1000, 0), null);
  assert.equal(etaSeconds(1000, 500), 2);
  assert.equal(formatEta(90), '1:30');
  assert.equal(formatEta(3661), '1:01:01');
});
