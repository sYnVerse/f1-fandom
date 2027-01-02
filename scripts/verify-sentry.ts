import assert from 'node:assert/strict';
import {
  createSentryOptions,
  isScannerProbePath,
  resolveCronMonitorSlug,
  scrubSensitiveText,
  stripUrlQueryAndHash,
} from '../src/sentry';

type SamplerContext = Parameters<
  NonNullable<ReturnType<typeof createSentryOptions>['tracesSampler']>
>[0];

function samplingCtx(overrides: Partial<SamplerContext> = {}): SamplerContext {
  return {
    name: '',
    attributes: {},
    inheritOrSampleWith: (fallback: number) => fallback,
    ...overrides,
  };
}

// 1. Disabled when SENTRY_DSN missing or empty
const optsOff = createSentryOptions({});
assert.equal(optsOff.enabled, false);
assert.equal(optsOff.dsn, undefined);
assert.equal(optsOff.environment, 'production');
assert.equal(optsOff.tracesSampler?.(samplingCtx({ attributes: { 'url.path': '/' } })), 0.1);

// 2. All 11 dataCollection categories explicitly disabled
assert.deepEqual(optsOff.dataCollection, {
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
});

// 3. URL query & hash stripping
assert.equal(
  stripUrlQueryAndHash('https://f1.example/api?token=abc&foo=bar#frag'),
  'https://f1.example/api',
);

// 4. Text scrubbing
const scrubbed = scrubSensitiveText(
  'Bot failed Bearer secret-tok at https://f1.example/api?lgpassword=pw lgtoken=tok alice@example.com',
);
assert.equal(scrubbed.includes('secret-tok'), false);
assert.equal(scrubbed.includes('lgpassword=pw'), false);
assert.equal(scrubbed.includes('lgtoken=tok'), false);
assert.equal(scrubbed.includes('alice@example.com'), false);

// 5. beforeSend strips user, request fields, query params, and secrets
const optsOn = createSentryOptions({
  SENTRY_DSN: 'https://key@example.ingest.us.sentry.io/1',
  SENTRY_ENVIRONMENT: 'development',
});
assert.equal(optsOn.enabled, true);
assert.equal(optsOn.tracesSampler?.(samplingCtx({ attributes: { 'url.path': '/' } })), 1.0);
for (const probe of [
  '/.env',
  '/.git/config',
  '/wp-admin/setup-config.php',
  '/wp-login.php',
  '/xmlrpc.php',
  '/config.json',
  '/appsettings.json',
  '/shell.php',
  '/login.aspx',
]) {
  assert.equal(isScannerProbePath(probe), true, probe);
  assert.equal(
    optsOff.tracesSampler?.(samplingCtx({ attributes: { 'url.path': probe } })),
    0,
    probe,
  );
  assert.equal(optsOn.tracesSampler?.(samplingCtx({ name: `GET ${probe}` })), 0, probe);
}
assert.equal(resolveCronMonitorSlug('0 * * * *'), 'f1-fandom-hourly-sync');
assert.equal(resolveCronMonitorSlug('*/21 * * * *'), 'f1-fandom-periodic-sync');
assert.equal(resolveCronMonitorSlug('0 0 * * *'), undefined);
assert.ok(optsOn.beforeSend);
const event = optsOn.beforeSend(
  {
    type: undefined,
    user: { id: 'u1', email: 'alice@example.com', ip_address: '1.2.3.4' },
    transaction: 'GET /api/sync?token=abc',
    request: {
      url: 'https://f1.example/api/sync?token=abc#h',
      cookies: { sid: 's' },
      headers: { authorization: 'Bearer secret' },
      data: { password: 'pw' },
      query_string: 'token=abc',
      env: { WIKI_BOT_PASSWORD: 'pw' },
    },
    extra: {
      turnstile_token: 'tt',
      ok_flag: true,
    },
  },
  {},
);
assert.ok(event && !(event instanceof Promise));
assert.equal(event.user, undefined);
assert.equal(event.transaction, 'GET /api/sync');
assert.equal(event.request?.url, 'https://f1.example/api/sync');
assert.equal(event.request?.cookies, undefined);
assert.equal(event.request?.headers, undefined);
assert.equal(event.request?.data, undefined);
assert.equal(event.request?.query_string, undefined);
assert.equal(event.request?.env, undefined);
assert.equal(event.extra?.turnstile_token, undefined);
assert.equal(event.extra?.ok_flag, true);

// 6. beforeBreadcrumb scrubs URLs and sensitive keys
assert.ok(optsOn.beforeBreadcrumb);
const crumb = optsOn.beforeBreadcrumb({
  category: 'fetch',
  data: {
    url: 'https://f1.example/api?secret=xyz',
    authorization: 'Bearer abc',
    status_code: 500,
  },
});
assert.equal(crumb?.data?.url, 'https://f1.example/api');
assert.equal(crumb?.data?.authorization, undefined);
assert.equal(crumb?.data?.status_code, 500);

// 7. release prefers SENTRY_RELEASE over CF_VERSION_METADATA.id
assert.equal(optsOff.release, undefined);
const optsWithRelease = createSentryOptions({
  SENTRY_DSN: 'https://key@example.ingest.us.sentry.io/1',
  CF_VERSION_METADATA: { id: 'ver-123', tag: '', timestamp: '2026-12-25T00:00:00Z' },
});
assert.equal(optsWithRelease.release, 'ver-123');
const optsWithExplicitRelease = createSentryOptions({
  SENTRY_DSN: 'https://key@example.ingest.us.sentry.io/1',
  SENTRY_RELEASE: 'git-sha-f1',
  CF_VERSION_METADATA: { id: 'ver-123', tag: '', timestamp: '2026-12-25T00:00:00Z' },
});
assert.equal(optsWithExplicitRelease.release, 'git-sha-f1');

// 8. beforeSendSpan drops sensitive/prefix/exact attrs, strips URL query/hash, preserves status_code
assert.ok(optsOn.beforeSendSpan);
const span = optsOn.beforeSendSpan({
  trace_id: '0123456789abcdef0123456789abcdef',
  span_id: '0123456789abcdef',
  name: 'GET /api/sync?token=abc#frag',
  start_timestamp: 1000,
  status: 'ok',
  is_segment: true,
  attributes: {
    'url.query': 'token=abc',
    'db.statement': 'SELECT * FROM secrets',
    'client.address': '203.0.113.10',
    'http.request.header.cookie': 'sid=secret',
    'http.response.header.set-cookie': 'sid=next',
    'db.query.parameter.0': 'pw',
    'user.email': 'alice@example.com',
    turnstile_token: 'tt-secret',
    'url.full': 'https://f1.example/api/sync?token=abc#frag',
    'http.url': 'https://f1.example/api/race?secret=1#top',
    'http.target': '/api/sync?lgpassword=pw#h',
    description: 'https://f1.example/hook?key=123#end',
    'sentry.op': 'http.server',
    'http.note': 'Bearer secret-tok',
    status_code: 200,
    'http.status_code': 200,
    'http.response.status_code': 200,
  },
});
assert.equal(span.name, 'GET /api/sync');
assert.equal('url.query' in span.attributes, false);
assert.equal('db.statement' in span.attributes, false);
assert.equal('client.address' in span.attributes, false);
assert.equal('http.request.header.cookie' in span.attributes, false);
assert.equal('http.response.header.set-cookie' in span.attributes, false);
assert.equal('db.query.parameter.0' in span.attributes, false);
assert.equal('user.email' in span.attributes, false);
assert.equal('turnstile_token' in span.attributes, false);
assert.equal(span.attributes['url.full'], 'https://f1.example/api/sync');
assert.equal(span.attributes['http.url'], 'https://f1.example/api/race');
assert.equal(span.attributes['http.target'], '/api/sync');
assert.equal(span.attributes.description, 'https://f1.example/hook');
assert.equal(span.attributes['sentry.op'], 'http.server');
assert.equal(span.attributes['http.note'], 'Bearer [Filtered]');
assert.equal(span.attributes.status_code, 200);
assert.equal(span.attributes['http.status_code'], 200);
assert.equal(span.attributes['http.response.status_code'], 200);

console.log('verify-sentry: PASS');
