import type { CloudflareOptions } from '@sentry/cloudflare';

export interface SentryEnv {
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}

const FILTERED = '[Filtered]';

const SAFE_KEY_EXACT = new Set([
  'status_code',
  'http.status_code',
  'http.response.status_code',
]);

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

export function stripUrlQueryAndHash(value: string): string {
  const qIdx = value.indexOf('?');
  const hIdx = value.indexOf('#');
  if (qIdx === -1 && hIdx === -1) return value;
  const cut =
    qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
  return value.slice(0, cut);
}

export function scrubSensitiveText(input: string): string {
  let text = input;
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) =>
    stripUrlQueryAndHash(match)
  );
  text = text.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi,
    `$1 ${FILTERED}`
  );
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
    FILTERED
  );
  text = text.replace(
    /\b(password|passwd|secret|token|turnstile|cookie|set-cookie|authorization|csrf|session_id|api[_-]?key|lgpassword|lgtoken)\s*([=:])\s*["']?[^&\s;"',}]+["']?/gi,
    `$1$2${FILTERED}`
  );
  text = text.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    FILTERED
  );
  return text;
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (SAFE_KEY_EXACT.has(lower)) return false;
  return SENSITIVE_KEY_PATTERN.test(lower);
}

function scrubRecord(
  record: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!record || typeof record !== 'object') return record;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (isSensitiveKey(key)) continue;
    if (typeof value === 'string') {
      cleaned[key] =
        key === 'url' || key === 'from' || key === 'to'
          ? stripUrlQueryAndHash(value)
          : scrubSensitiveText(value);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      cleaned[key] = scrubRecord(value as Record<string, unknown>);
    } else {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

function scrubBreadcrumb<T extends { message?: string; data?: Record<string, unknown> }>(
  crumb: T
): T {
  const next = { ...crumb };
  if (typeof next.message === 'string') {
    next.message = scrubSensitiveText(next.message);
  }
  if (next.data && typeof next.data === 'object') {
    next.data = scrubRecord(next.data);
  }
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
  if (typeof request.url === 'string') {
    request.url = stripUrlQueryAndHash(request.url);
  }
}

function scrubExceptionValues(exception: SentryErrorEvent['exception']): void {
  if (!exception?.values) return;
  for (const exc of exception.values) {
    if (typeof exc.value === 'string') {
      exc.value = scrubSensitiveText(exc.value);
    }
  }
}

function scrubContexts(
  contexts: SentryErrorEvent['contexts']
): SentryErrorEvent['contexts'] {
  if (!contexts || typeof contexts !== 'object') return contexts;
  const cleanedContexts = { ...contexts };
  if (cleanedContexts.request && typeof cleanedContexts.request === 'object') {
    cleanedContexts.request = scrubRecord(
      cleanedContexts.request as Record<string, unknown>
    );
  }
  return cleanedContexts;
}

function scrubEvent(event: SentryErrorEvent): SentryErrorEvent {
  delete event.user;
  scrubRequest(event.request);

  if (typeof event.transaction === 'string') {
    event.transaction = stripUrlQueryAndHash(event.transaction);
  }
  if (typeof event.message === 'string') {
    event.message = scrubSensitiveText(event.message);
  }

  scrubExceptionValues(event.exception);

  if (Array.isArray(event.breadcrumbs)) {
    event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb);
  }
  if (event.extra && typeof event.extra === 'object') {
    event.extra = scrubRecord(event.extra as Record<string, unknown>);
  }
  event.contexts = scrubContexts(event.contexts);

  return event;
}

function scrubSpanAttributes(
  attributes: Record<string, unknown>
): Record<string, unknown> {
  const cleanedAttrs: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (shouldDropSpanAttribute(key)) continue;
    if (typeof value !== 'string') {
      cleanedAttrs[key] = value;
      continue;
    }
    cleanedAttrs[key] = URL_LIKE_ATTR_KEYS.has(key.toLowerCase())
      ? stripUrlQueryAndHash(value)
      : scrubSensitiveText(value);
  }
  return cleanedAttrs;
}

function scrubSpan(span: SentryStreamedSpan): SentryStreamedSpan {
  const next = { ...span };
  if (typeof next.name === 'string') {
    next.name = stripUrlQueryAndHash(next.name);
  }
  if (next.attributes && typeof next.attributes === 'object') {
    next.attributes = scrubSpanAttributes(
      next.attributes as Record<string, unknown>
    );
  }
  return next;
}

export function createSentryOptions(env: SentryEnv): CloudflareOptions {
  const environment = env.SENTRY_ENVIRONMENT || 'production';
  const dsn = env.SENTRY_DSN || undefined;
  const release = env.CF_VERSION_METADATA?.id;

  return {
    dsn,
    enabled: Boolean(dsn),
    environment,
    ...(release ? { release } : {}),
    tracesSampleRate: environment === 'development' ? 1.0 : 0.1,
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
