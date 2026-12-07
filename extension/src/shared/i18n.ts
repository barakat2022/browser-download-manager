// Arabic/English UI strings (PRD LOC-001…004).
//
// Numbers, byte sizes, speeds and URLs always use Latin digits and are never
// reversed, even in RTL layout: only the layout direction changes.

export type Locale = 'en' | 'ar';

type Dictionary = Record<string, string>;

const en: Dictionary = {
  'app.title': 'Download Manager',
  'tagline': 'Automatic, resumable downloads',
  'status.engine': 'Engine',
  'status.connected': 'Connected',
  'status.notInstalled': 'Not installed',
  'status.disconnected': 'Disconnected',
  'status.versionMismatch': 'Version mismatch',
  'status.checking': 'Checking…',
  'popup.active': 'Active downloads',
  'popup.totalSpeed': 'Total speed',
  'popup.none': 'No active downloads',
  'popup.quickAdd': 'Add a URL',
  'popup.openDashboard': 'Open dashboard',
  'popup.autoCaptureOff': 'Automatic capture is off',
  'popup.autoCaptureNeedsPermission': 'Automatic capture needs site access',
  'tab.active': 'Active',
  'tab.queued': 'Queued',
  'tab.paused': 'Paused',
  'tab.completed': 'Completed',
  'tab.failed': 'Failed',
  'column.filename': 'File',
  'column.progress': 'Progress',
  'column.size': 'Size',
  'column.speed': 'Speed',
  'column.eta': 'Time left',
  'column.state': 'State',
  'column.origin': 'Source',
  'column.actions': 'Actions',
  'state.prepared': 'Preparing',
  'state.queued': 'Queued',
  'state.downloading': 'Downloading',
  'state.paused': 'Paused',
  'state.waiting_network': 'Waiting for network',
  'state.retrying': 'Retrying',
  'state.finalizing': 'Finalizing',
  'state.completed': 'Completed',
  'state.failed': 'Failed',
  'state.cancelled': 'Cancelled',
  'action.pause': 'Pause',
  'action.resume': 'Resume',
  'action.cancel': 'Cancel',
  'action.retry': 'Retry',
  'action.open': 'Open',
  'action.show': 'Show in folder',
  'action.remove': 'Remove from list',
  'action.delete': 'Delete file',
  'action.allowSiteSession': 'Allow this site session',
  'action.addUrl': 'Download with manager',
  'action.add': 'Add',
  'action.close': 'Close',
  'action.reconnect': 'Reconnect',
  'action.enableAutoCapture': 'Enable automatic capture',
  'action.refresh': 'Refresh',
  'metric.active': 'Active downloads',
  'metric.speed': 'Total speed',
  'metric.done': 'Completed',
  'empty.title': 'No downloads yet',
  'empty.hint': 'Downloads started in the browser appear here automatically.',
  'details.title': 'Details',
  'details.url': 'URL',
  'details.destination': 'Destination',
  'details.connections': 'Connections',
  'details.validator': 'Validator',
  'details.rangeSupport': 'Byte ranges',
  'details.retries': 'Retries',
  'details.lastError': 'Last issue',
  'details.sha256': 'SHA-256 (local)',
  'details.resumable': 'Resumable',
  'details.timeline': 'Timeline',
  'details.created': 'Created',
  'details.completed': 'Completed',
  'details.singleConnectionReason': 'Why one connection',
  'reason.smallFile': 'The file is below the segmented threshold.',
  'reason.noRange': 'The server does not support byte ranges.',
  'reason.noValidator': 'The server sent no strong validator, so a resumed file cannot be proven current.',
  'reason.userSetting': 'Your connection setting is one.',
  'reason.unknown': 'Time left is unknown.',
  'settings.title': 'Settings',
  'settings.downloadDir': 'Download folder',
  'settings.connections': 'Connections per file',
  'settings.concurrent': 'Active downloads',
  'settings.speedLimit': 'Speed limit (KB/s, empty = unlimited)',
  'settings.minSize': 'Segmented downloads start at (MB)',
  'settings.notifications': 'Notifications',
  'settings.failureOnly': 'Only notify about failures',
  'settings.language': 'Language',
  'settings.autoCapture': 'Automatic capture',
  'settings.exclusions': 'Always use the browser for these sites',
  'settings.save': 'Save',
  'settings.turbo': 'Turbo',
  'settings.turboHint': '16 connections per file, 8 MB segments, no speed limit. Servers that throttle may still cap the rate.',
  'settings.turboApplied': 'Turbo applied: 16 connections, no speed limit.',
  'settings.saved': 'Saved',
  'settings.adjusted': 'Some values were adjusted to stay in range.',
  'setup.title': 'Set up the download engine',
  'setup.step1': 'Build the native host: `cd native && cargo build --release -p bdm-host`.',
  'setup.step2':
    'For Brave, register it from the project folder: `node scripts/register-host.mjs --extension-id <id> --browser brave` (copy the ID from brave://extensions).',
  'setup.step3': 'Reload the extension; it reconnects to the native host automatically.',
  'setup.step4': 'Enable automatic capture if you want eligible downloads taken over.',
  'setup.hint': 'If Chrome says “Specified native messaging host not found”, register the host using the steps below.',
  'addUrl.title': 'Download a direct link',
  'addUrl.placeholder': 'https://example.com/file.zip',
  'addUrl.filename': 'Save as',
  'addUrl.saved': 'Added to the queue.',
  'error.generic': 'Something went wrong.',
  'error.notConnected': 'The engine is not connected, so the download stays in the browser.',
  'error.engineMissing':
    'The native host was not found. Build it with `cd native && cargo build --release -p bdm-host`, then register Brave from the project folder with `node scripts/register-host.mjs --extension-id <id> --browser brave` (copy the ID from brave://extensions).',
  'bhb.browserManaged': 'Handled by the browser',
  'bhb.engineManaged': 'Handled by the engine',
  'fallbacks.toggle': 'Kept by the browser',
  'fallbacks.title': 'Downloads kept by the browser',
  'fallbacks.hint': 'These were left to the browser, with the reason why.',
  'fallbacks.matched-non-get': 'A POST/PUT/PATCH/DELETE request to this exact URL was observed.',
  'fallbacks.handler-failed': 'The capture handler hit an unexpected error; see the service worker console.',
  'settings.groupDownload': 'Download',
  'settings.groupNetwork': 'Network',
  'settings.groupBehavior': 'Behavior',
  'reason.captureNoPermission': 'Automatic capture is off or this site is excluded; the browser kept this download.',
  'reason.captureMethodUnknown': 'The request method could not be proven to be a plain GET; the browser kept this download.',
  'reason.captureAmbiguous': 'Several requests matched this download, so the browser kept it.',
  'reason.captureIncognito': 'Incognito downloads always stay in the browser.',
  'reason.captureDanger': 'The browser has not cleared this file, so the browser kept it.',
  'reason.engineNotConnected': 'The engine was not connected; the browser kept this download.',
  'reason.rangeUnsupported': 'The server does not support byte ranges; the browser kept this download.',
  'reason.rangeInvalid': 'The server answered a range request incorrectly; the transfer was stopped.',
  'reason.validatorMissing': 'The server sent no strong validator; the browser kept this download.',
  'reason.resourceChanged': 'The file changed on the server; the partial file was not continued.',
  'reason.authRequired': 'This site needs your session. Allow this site session, then retry.',
  'reason.authNotGranted': 'Cookie access was not granted for this site.',
  'reason.redirectCrossOrigin': 'The download redirected to another site and was not followed with your session.',
  'reason.ssrfBlocked': 'This is a local or private address and is not downloaded by the engine.',
  'reason.rateLimited': 'The server asked to slow down; the download is waiting.',
  'reason.networkOffline': 'The connection was lost; the download will resume.',
  'reason.diskFull': 'The disk is full.',
  'reason.fileAccessDenied': 'The file could not be written or opened; check the folder and permissions.',
  'reason.handoffRollback': 'The handoff failed safely and the browser kept the download.',
  'reason.urlRejected': 'This is not a direct HTTP or HTTPS link.',
  'reason.pathRejected': 'The destination path was rejected for safety.',
  'reason.httpStatus': 'The server refused the download.',
  'reason.protocolInvalid': 'The engine and the extension disagreed about the message format.',
  'notify.completed': 'Download complete',
  'notify.failed': 'Download failed',
  'empty.list': 'Nothing here yet.',
};

const ar: Dictionary = {
  'app.title': 'مدير التنزيلات',
  'tagline': 'تنزيلات تلقائية قابلة للاستئناف',
  'status.engine': 'المحرك',
  'status.connected': 'متصل',
  'status.notInstalled': 'غير مثبت',
  'status.disconnected': 'غير متصل',
  'status.versionMismatch': 'إصدار غير متوافق',
  'status.checking': 'جارٍ التحقق…',
  'popup.active': 'التنزيلات النشطة',
  'popup.totalSpeed': 'السرعة الإجمالية',
  'popup.none': 'لا توجد تنزيلات نشطة',
  'popup.quickAdd': 'إضافة رابط',
  'popup.openDashboard': 'فتح لوحة التحكم',
  'popup.autoCaptureOff': 'الالتقاط التلقائي متوقف',
  'popup.autoCaptureNeedsPermission': 'الالتقاط التلقائي يحتاج صلاحية المواقع',
  'tab.active': 'نشط',
  'tab.queued': 'في الانتظار',
  'tab.paused': 'متوقف مؤقتًا',
  'tab.completed': 'مكتمل',
  'tab.failed': 'فشل',
  'column.filename': 'الملف',
  'column.progress': 'التقدم',
  'column.size': 'الحجم',
  'column.speed': 'السرعة',
  'column.eta': 'الوقت المتبقي',
  'column.state': 'الحالة',
  'column.origin': 'المصدر',
  'column.actions': 'إجراءات',
  'state.prepared': 'جارٍ التحضير',
  'state.queued': 'في الانتظار',
  'state.downloading': 'جارٍ التنزيل',
  'state.paused': 'متوقف مؤقتًا',
  'state.waiting_network': 'بانتظار الشبكة',
  'state.retrying': 'إعادة المحاولة',
  'state.finalizing': 'جارٍ الإنهاء',
  'state.completed': 'مكتمل',
  'state.failed': 'فشل',
  'state.cancelled': 'ملغى',
  'action.pause': 'إيقاف مؤقت',
  'action.resume': 'استئناف',
  'action.cancel': 'إلغاء',
  'action.retry': 'إعادة المحاولة',
  'action.open': 'فتح',
  'action.show': 'إظهار في المجلد',
  'action.remove': 'إزالة من القائمة',
  'action.delete': 'حذف الملف',
  'action.allowSiteSession': 'السماح بجلسة هذا الموقع',
  'action.addUrl': 'التنزيل بالمدير',
  'action.add': 'إضافة',
  'action.close': 'إغلاق',
  'action.reconnect': 'إعادة الاتصال',
  'action.enableAutoCapture': 'تفعيل الالتقاط التلقائي',
  'action.refresh': 'تحديث',
  'metric.active': 'التنزيلات النشطة',
  'metric.speed': 'السرعة الإجمالية',
  'metric.done': 'مكتمل',
  'empty.title': 'لا توجد تنزيلات بعد',
  'empty.hint': 'تظهر التنزيلات التي تبدأ في المتصفح هنا تلقائيًا.',
  'details.title': 'التفاصيل',
  'details.url': 'الرابط',
  'details.destination': 'المسار',
  'details.connections': 'الاتصالات',
  'details.validator': 'المعرّف',
  'details.rangeSupport': 'نطاقات البايت',
  'details.retries': 'المحاولات',
  'details.lastError': 'آخر مشكلة',
  'details.sha256': 'SHA-256 (محلي)',
  'details.resumable': 'قابل للاستئناف',
  'details.timeline': 'الخط الزمني',
  'details.created': 'أُنشئ',
  'details.completed': 'اكتمل',
  'details.singleConnectionReason': 'سبب اتصال واحد',
  'reason.smallFile': 'حجم الملف أقل من حد التنزيل المجزأ.',
  'reason.noRange': 'الخادم لا يدعم نطاقات البايت.',
  'reason.noValidator': 'لم يرسل الخادم معرّفًا قويًا، لذا لا يمكن التأكد من أن الملف لم يتغير.',
  'reason.userSetting': 'إعداد الاتصالات لديك هو واحد.',
  'reason.unknown': 'الوقت المتبقي غير معروف.',
  'settings.title': 'الإعدادات',
  'settings.downloadDir': 'مجلد التنزيل',
  'settings.connections': 'عدد الاتصالات لكل ملف',
  'settings.concurrent': 'التنزيلات النشطة',
  'settings.speedLimit': 'حد السرعة (كيلوبايت/ث، فارغ = بلا حد)',
  'settings.minSize': 'يبدأ التنزيل المجزأ عند (ميجابايت)',
  'settings.notifications': 'الإشعارات',
  'settings.failureOnly': 'الإشعار عند الفشل فقط',
  'settings.language': 'اللغة',
  'settings.autoCapture': 'الالتقاط التلقائي',
  'settings.exclusions': 'استخدم المتصفح دائمًا لهذه المواقع',
  'settings.save': 'حفظ',
  'settings.turbo': 'توربو',
  'settings.turboHint': '‏16 اتصالًا لكل ملف، مقاطع 8 ميغابايت، بلا حد للسرعة. قد يفرض الخادم حدًا أقصى رغم ذلك.',
  'settings.turboApplied': 'فُعّل توربو: ‏16 اتصالًا وبلا حد للسرعة.',
  'settings.saved': 'تم الحفظ',
  'settings.adjusted': 'عُدِّلت بعض القيم لتبقى ضمن الحدود.',
  'setup.title': 'إعداد محرك التنزيل',
  'setup.step1': 'ابنِ المضيف الأصلي: `cd native && cargo build --release -p bdm-host`.',
  'setup.step2':
    'في Brave، سجّله من مجلد المشروع: `node scripts/register-host.mjs --extension-id <id> --browser brave` (انسخ المعرّف من brave://extensions).',
  'setup.step3': 'أعد تحميل الإضافة؛ ستتصل بالمضيف الأصلي تلقائيًا.',
  'setup.step4': 'فعّل الالتقاط التلقائي إن أردت تنزيل الملفات المؤهلة عبر المحرك.',
  'setup.hint': 'إذا ظهرت رسالة “Specified native messaging host not found”، فسجّل المضيف بالخطوات أدناه.',
  'addUrl.title': 'تنزيل رابط مباشر',
  'addUrl.placeholder': 'https://example.com/file.zip',
  'addUrl.filename': 'حفظ باسم',
  'addUrl.saved': 'أُضيف إلى قائمة الانتظار.',
  'error.generic': 'حدث خطأ ما.',
  'error.notConnected': 'المحرك غير متصل، لذا يبقى التنزيل في المتصفح.',
  'error.engineMissing':
    'تعذّر العثور على المضيف الأصلي. ابنِه بالأمر `cd native && cargo build --release -p bdm-host`، ثم سجّل Brave من مجلد المشروع بالأمر `node scripts/register-host.mjs --extension-id <id> --browser brave` (انسخ المعرّف من brave://extensions).',
  'bhb.browserManaged': 'يديره المتصفح',
  'bhb.engineManaged': 'يديره المحرك',
  'fallbacks.toggle': 'بقي في المتصفح',
  'fallbacks.title': 'تنزيلات أبقاها المتصفح',
  'fallbacks.hint': 'تُركت هذه التنزيلات للمتصفح، وهذا سبب تركها.',
  'fallbacks.matched-non-get': 'رُصد طلب POST/PUT/PATCH/DELETE إلى الرابط نفسه.',
  'fallbacks.handler-failed': 'حدث خطأ غير متوقع في معالج الالتقاط؛ راجع سجل عامل الخدمة.',
  'settings.groupDownload': 'التنزيل',
  'settings.groupNetwork': 'الشبكة',
  'settings.groupBehavior': 'السلوك',
  'reason.captureNoPermission': 'الالتقاط التلقائي متوقف أو هذا الموقع مستثنى؛ أبقى المتصفح هذا التنزيل.',
  'reason.captureMethodUnknown': 'لم يتأكد أن الطلب هو GET مباشر؛ أبقى المتصفح هذا التنزيل.',
  'reason.captureAmbiguous': 'تطابقت طلبات متعددة مع هذا التنزيل، فأبقاه المتصفح.',
  'reason.captureIncognito': 'تنزيلات التصفح الخفي تبقى في المتصفح دائمًا.',
  'reason.captureDanger': 'لم يتحقق المتصفح من سلامة الملف، فأبقاه.',
  'reason.engineNotConnected': 'المحرك لم يكن متصلًا؛ أبقى المتصفح هذا التنزيل.',
  'reason.rangeUnsupported': 'الخادم لا يدعم نطاقات البايت؛ أبقى المتصفح هذا التنزيل.',
  'reason.rangeInvalid': 'أجاب الخادم على طلب النطاق إجابة خاطئة؛ أُوقف النقل.',
  'reason.validatorMissing': 'لم يرسل الخادم معرّفًا قويًا؛ أبقى المتصفح هذا التنزيل.',
  'reason.resourceChanged': 'تغيّر الملف على الخادم؛ لم يُستكمل الملف الجزئي.',
  'reason.authRequired': 'هذا الموقع يحتاج جلستك. اسمح بجلسة الموقع ثم أعد المحاولة.',
  'reason.authNotGranted': 'لم يُمنح الوصول إلى كوكيز هذا الموقع.',
  'reason.redirectCrossOrigin': 'أعاد التنزيل التوجيه إلى موقع آخر ولم يُتبع بجلستك.',
  'reason.ssrfBlocked': 'هذا عنوان محلي أو خاص، ولا ينزّله المحرك.',
  'reason.rateLimited': 'طلب الخادم التمهّل؛ التنزيل في الانتظار.',
  'reason.networkOffline': 'انقطع الاتصال؛ سيُستأنف التنزيل.',
  'reason.diskFull': 'القرص ممتلئ.',
  'reason.fileAccessDenied': 'تعذّر كتابة الملف أو فتحه؛ تحقّق من المجلد والصلاحيات.',
  'reason.handoffRollback': 'فشل التسليم بأمان وأبقى المتصفح التنزيل.',
  'reason.urlRejected': 'هذا ليس رابط HTTP أو HTTPS مباشرًا.',
  'reason.pathRejected': 'رُفض مسار الحفظ لأسباب أمنية.',
  'reason.httpStatus': 'رفض الخادم التنزيل.',
  'reason.protocolInvalid': 'اختلف المحرك والإضافة في صيغة الرسالة.',
  'notify.completed': 'اكتمل التنزيل',
  'notify.failed': 'فشل التنزيل',
  'empty.list': 'لا شيء هنا بعد.',
};

const dictionaries: Record<Locale, Dictionary> = { en, ar };

export const REASON_MESSAGES: Record<string, string> = {
  CAPTURE_NO_PERMISSION: 'Automatic capture is off or this site is excluded; the browser keeps this download.',
  CAPTURE_METHOD_UNKNOWN: 'The request method could not be proven to be a plain GET; the browser keeps this download.',
  CAPTURE_AMBIGUOUS_REQUEST_MATCH: 'Several requests matched this download; the browser keeps it.',
  CAPTURE_INCOGNITO_SKIPPED: 'Incognito downloads always stay in the browser.',
  CAPTURE_DANGER_SKIPPED: 'The browser has not cleared this file, so the browser keeps it.',
  ENGINE_NOT_CONNECTED: 'The engine is not connected; the browser keeps this download.',
  RANGE_UNSUPPORTED: 'The server does not support byte ranges; the browser keeps this download.',
  RANGE_RESPONSE_INVALID: 'The server answered a range request incorrectly; the transfer was stopped.',
  VALIDATOR_MISSING: 'The server sent no strong validator; the browser keeps this download.',
  RESOURCE_CHANGED: 'The file changed on the server; the partial file was not continued.',
  AUTH_REQUIRED: 'This site needs your session. Allow this site session, then retry.',
  AUTH_NOT_GRANTED: 'Cookie access was not granted for this site.',
  REDIRECT_CROSS_ORIGIN: 'The download redirected to another site and was not followed with your session.',
  SSRF_BLOCKED: 'This address is a local or private address and is not downloaded by the engine.',
  SERVER_RATE_LIMITED: 'The server asked to slow down; the download is waiting.',
  NETWORK_OFFLINE: 'The connection was lost; the download will resume.',
  DISK_FULL: 'The disk is full.',
  FILE_ACCESS_DENIED: 'The file could not be written; check the folder and permissions.',
  HANDOFF_ROLLBACK: 'The handoff failed safely and the browser kept the download.',
  URL_REJECTED: 'This is not a direct HTTP or HTTPS link.',
  PATH_REJECTED: 'The destination path was rejected for safety.',
  HTTP_STATUS: 'The server refused the download.',
  PROTOCOL_INVALID: 'The engine and the extension disagreed about the message format.',
};

export function dirFor(locale: Locale): 'rtl' | 'ltr' {
  return locale === 'ar' ? 'rtl' : 'ltr';
}

/** Maps an engine reason code to a localized sentence. */
const REASON_KEYS: Record<string, string> = {
  CAPTURE_NO_PERMISSION: 'reason.captureNoPermission',
  CAPTURE_METHOD_UNKNOWN: 'reason.captureMethodUnknown',
  CAPTURE_AMBIGUOUS_REQUEST_MATCH: 'reason.captureAmbiguous',
  CAPTURE_INCOGNITO_SKIPPED: 'reason.captureIncognito',
  CAPTURE_DANGER_SKIPPED: 'reason.captureDanger',
  ENGINE_NOT_CONNECTED: 'reason.engineNotConnected',
  RANGE_UNSUPPORTED: 'reason.rangeUnsupported',
  RANGE_RESPONSE_INVALID: 'reason.rangeInvalid',
  VALIDATOR_MISSING: 'reason.validatorMissing',
  RESOURCE_CHANGED: 'reason.resourceChanged',
  AUTH_REQUIRED: 'reason.authRequired',
  AUTH_NOT_GRANTED: 'reason.authNotGranted',
  REDIRECT_CROSS_ORIGIN: 'reason.redirectCrossOrigin',
  SSRF_BLOCKED: 'reason.ssrfBlocked',
  SERVER_RATE_LIMITED: 'reason.rateLimited',
  NETWORK_OFFLINE: 'reason.networkOffline',
  DISK_FULL: 'reason.diskFull',
  FILE_ACCESS_DENIED: 'reason.fileAccessDenied',
  HANDOFF_ROLLBACK: 'reason.handoffRollback',
  URL_REJECTED: 'reason.urlRejected',
  PATH_REJECTED: 'reason.pathRejected',
  HTTP_STATUS: 'reason.httpStatus',
  PROTOCOL_INVALID: 'reason.protocolInvalid',
};

export function reasonText(locale: Locale, code: string | null | undefined): string {
  const key = code ? REASON_KEYS[code] : undefined;
  return key ? t(locale, key) : t(locale, 'error.generic');
}

export function t(locale: Locale, key: string, params?: Record<string, string | number>): string {
  const dictionary = dictionaries[locale] ?? dictionaries.en;
  let message = dictionary[key] ?? dictionaries.en[key] ?? key;
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      message = message.replaceAll(`{${name}}`, String(value));
    }
  }
  return message;
}

/** Numbers use Latin digits in both languages (LOC-002/003). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value < 10 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

export function formatSpeed(bytesPerSecond: number | null | undefined): string {
  if (bytesPerSecond === null || bytesPerSecond === undefined || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return '—';
  }
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** `null` means unknown: an ETA is never invented (PRD 11.3). */
export function formatEta(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

/** ETA from committed bytes and a measured speed; `null` when not measurable. */
export function etaSeconds(remainingBytes: number, speedBps: number | null | undefined): number | null {
  if (!speedBps || speedBps <= 0 || remainingBytes <= 0) return null;
  return remainingBytes / speedBps;
}
