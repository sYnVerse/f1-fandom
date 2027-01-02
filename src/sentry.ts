import * as Sentry from '@sentry/cloudflare';
import type { CloudflareOptions } from '@sentry/cloudflare';

export interface SentryEnv {
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  SENTRY_RELEASE?: string;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}

export const F1_CRON_MONITOR_SLUGS: Record<string, string> = {
  '0 * * * *': 'f1-fandom-hourly-sync',
  '*/21 * * * *': 'f1-fandom-periodic-sync',
};

export function resolveCronMonitorSlug(cron: string): string | undefined {
  return F1_CRON_MONITOR_SLUGS[cron];
}

const SCANNER_PROBE_PATTERNS: RegExp[] = [
  /^\/\.env(?:$|[/.])/i,
  /^\/\.git(?:$|\/)/i,
  /^\/wp-admin(?:$|\/)/i,
  /^\/wp-login(?:\.php)?(?:$|\/)/i,
  /^\/xmlrpc\.php$/i,
  /^\/config\.json$/i,
  /^\/appsettings\.json$/i,
  /\.php$/i,
  /\.aspx?$/i,
];

const FILTERED = '[Filtered]';

const SAFE_KEY_EXACT = new Set(['status_code', 'http.status_code', 'http.response.status_code']);

const SENSITIVE_KEY_PATTERN =
  /(cookie|set-cookie|auth|authorization|password|passwd|secret|token|turnstile|bot_pass|credential|csrf|session|api[_-]?key|email|body|header|query)/i;

const DROP_SPAN_ATTR_EXACT = new Set([
  'url.query',
  'url.fragment',
  'http.query',
  'http.fragment',
  'db.query.text',
  'db.statement',
  'client.address',
  'network.peer.address',
]);

const DROP_SPAN_ATTR_PREFIX = [
  'http.request.header.',
  'http.response.header.',
  'http.request.body.',
  'http.response.body.',
  'db.query.parameter.',
  'user.',
  'enduser.',
];

const URL_LIKE_ATTR_KEYS = new Set([
  'url.full',
  'http.url',
  'http.target',
  'url.original',
  'description',
]);

const URL_RECORD_KEYS = new Set(['url', 'from', 'to']);

type RecordEntry = [key: string, value: unknown];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object') return false;
  if (value === null) return false;
  return !Array.isArray(value);
}

export function stripUrlQueryAndHash(value: string): string {
  const candidates = [value.indexOf('?'), value.indexOf('#')].filter((index) => index !== -1);
  if (candidates.length === 0) return value;
  return value.slice(0, Math.min(...candidates));
}

export function scrubSensitiveText(input: string): string {
  let text = input;
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, stripUrlQueryAndHash);
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, `$1 ${FILTERED}`);
  text = text.replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, FILTERED);
  text = text.replace(
    /\b(password|passwd|secret|token|turnstile|cookie|set-cookie|authorization|csrf|session_id|api[_-]?key|lgpassword|lgtoken)\s*([=:])\s*["']?[^&\s;"',}]+["']?/gi,
    `$1$2${FILTERED}`,
  );
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, FILTERED);
  return text;
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (SAFE_KEY_EXACT.has(lower)) return false;
  return SENSITIVE_KEY_PATTERN.test(lower);
}

function scrubEntryValue(entry: RecordEntry): unknown {
  const [key, value] = entry;
  if (typeof value === 'string') {
    return URL_RECORD_KEYS.has(key) ? stripUrlQueryAndHash(value) : scrubSensitiveText(value);
  }
  if (isPlainObject(value)) return scrubRecord(value);
  return value;
}

function scrubRecordEntry(entry: RecordEntry): RecordEntry | null {
  if (isSensitiveKey(entry[0])) return null;
  return [entry[0], scrubEntryValue(entry)];
}

function scrubRecord(
  record: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!isPlainObject(record)) return record;
  const entries = Object.entries(record)
    .map(scrubRecordEntry)
    .filter((entry): entry is RecordEntry => entry !== null);
  return Object.fromEntries(entries);
}

function scrubOptionalUrl(value: string | undefined): string | undefined {
  return typeof value === 'string' ? stripUrlQueryAndHash(value) : value;
}

function scrubOptionalText(value: string | undefined): string | undefined {
  return typeof value === 'string' ? scrubSensitiveText(value) : value;
}

function scrubBreadcrumb<T extends { message?: string; data?: Record<string, unknown> }>(
  crumb: T,
): T {
  const next = { ...crumb };
  next.message = scrubOptionalText(next.message);
  next.data = scrubRecord(next.data);
  return next;
}

function shouldDropSpanAttribute(key: string): boolean {
  const lower = key.toLowerCase();
  if (SAFE_KEY_EXACT.has(lower)) return false;
  if (DROP_SPAN_ATTR_EXACT.has(lower)) return true;
  if (DROP_SPAN_ATTR_PREFIX.some((prefix) => lower.startsWith(prefix))) {
    return true;
  }
  return SENSITIVE_KEY_PATTERN.test(lower);
}

type SentryErrorEvent = Parameters<NonNullable<CloudflareOptions['beforeSend']>>[0];
type SentryStreamedSpan = Parameters<NonNullable<CloudflareOptions['beforeSendSpan']>>[0];

function scrubRequest(request: SentryErrorEvent['request']): void {
  if (!request) return;
  delete request.cookies;
  delete request.headers;
  delete request.data;
  delete request.query_string;
  delete request.env;
  request.url = scrubOptionalUrl(request.url);
}

function scrubExceptionValues(exception: SentryErrorEvent['exception']): void {
  exception?.values?.forEach((exc) => {
    exc.value = scrubOptionalText(exc.value);
  });
}

function scrubContexts(contexts: SentryErrorEvent['contexts']): SentryErrorEvent['contexts'] {
  if (!isPlainObject(contexts)) return contexts;
  const cleanedContexts = { ...contexts };
  if (isPlainObject(cleanedContexts.request)) {
    cleanedContexts.request = scrubRecord(cleanedContexts.request);
  }
  return cleanedContexts;
}

function scrubEvent(event: SentryErrorEvent): SentryErrorEvent {
  delete event.user;
  scrubRequest(event.request);
  event.transaction = scrubOptionalUrl(event.transaction);
  event.message = scrubOptionalText(event.message);
  scrubExceptionValues(event.exception);
  event.breadcrumbs = event.breadcrumbs?.map(scrubBreadcrumb);
  event.extra = scrubRecord(event.extra as Record<string, unknown> | undefined);
  event.contexts = scrubContexts(event.contexts);
  return event;
}

function scrubSpanEntryValue(entry: RecordEntry): unknown {
  const [key, value] = entry;
  if (typeof value !== 'string') return value;
  return URL_LIKE_ATTR_KEYS.has(key.toLowerCase())
    ? stripUrlQueryAndHash(value)
    : scrubSensitiveText(value);
}

function scrubSpanEntry(entry: RecordEntry): RecordEntry | null {
  if (shouldDropSpanAttribute(entry[0])) return null;
  return [entry[0], scrubSpanEntryValue(entry)];
}

function scrubSpanAttributes(attributes: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(attributes)
    .map(scrubSpanEntry)
    .filter((entry): entry is RecordEntry => entry !== null);
  return Object.fromEntries(entries);
}

function scrubSpan(span: SentryStreamedSpan): SentryStreamedSpan {
  const next = { ...span };
  next.name = scrubOptionalUrl(next.name) ?? next.name;
  if (isPlainObject(next.attributes)) {
    next.attributes = scrubSpanAttributes(next.attributes);
  }
  return next;
}

type TraceSamplingContext = Parameters<NonNullable<CloudflareOptions['tracesSampler']>>[0];

function extractPathname(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (raw.startsWith('/')) {
    return stripUrlQueryAndHash(raw);
  }
  try {
    return new URL(raw).pathname;
  } catch {
    return null;
  }
}

function extractPathFromName(name: unknown): string | null {
  if (typeof name !== 'string' || name.length === 0) return null;
  const trimmed = name.trim();
  const spaceIndex = trimmed.indexOf(' ');
  const candidate = spaceIndex === -1 ? trimmed : trimmed.slice(spaceIndex + 1);
  return extractPathname(candidate);
}

function resolveSamplingPathname(context: TraceSamplingContext): string | null {
  const attrs = context.attributes as Record<string, unknown> | undefined;
  const candidates = [
    extractPathname(context.normalizedRequest?.url),
    extractPathname(attrs?.['url.path']),
    extractPathname(attrs?.['http.target']),
    extractPathname(attrs?.['url.full']),
    extractPathFromName(context.name),
  ];
  return candidates.find((path) => path !== null) ?? null;
}

export function isScannerProbePath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  const clean = stripUrlQueryAndHash(pathname);
  return SCANNER_PROBE_PATTERNS.some((pattern) => pattern.test(clean));
}

function createTracesSampler(environment: string): NonNullable<CloudflareOptions['tracesSampler']> {
  const baseRate = environment === 'development' ? 1.0 : 0.1;
  return (context) => (isScannerProbePath(resolveSamplingPathname(context)) ? 0 : baseRate);
}

export function createSentryOptions(env: SentryEnv): CloudflareOptions {
  const environment = env.SENTRY_ENVIRONMENT || 'production';
  const dsn = env.SENTRY_DSN || undefined;
  const release = env.SENTRY_RELEASE?.trim() || env.CF_VERSION_METADATA?.id;

  return {
    dsn,
    enabled: Boolean(dsn),
    environment,
    ...(release ? { release } : {}),
    integrations: [
      Sentry.cronTriggersIntegration({
        monitorSlug: resolveCronMonitorSlug,
      }),
    ],
    tracesSampler: createTracesSampler(environment),
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
    beforeSendSpan: scrubSpan,
  };
}
