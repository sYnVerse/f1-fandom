/**
 * Extended unit tests for publish-guard, url-allowlist, wikitext-sanitize,
 * and season-roster-2026 edge cases.
 * Run: tsx scripts/verify-publish-guard.ts
 */
import {
  assertAllowedPublishTitle,
  assertAllowedStatsTemplateNames,
  assertPublishTextSize,
  enforcePublishRateLimit,
  guardErrorResponse,
  isAllowedPublishTitle,
  MAX_PUBLISH_WIKITEXT_CHARS,
  PUBLISH_RATE_LIMIT_PER_HOUR,
  PublishGuardError,
  resolvePublishCredentials,
} from '../src/publish-guard';
import {
  assertAllowlistedHostname,
  assertAllowlistedHttpsUrl,
  isAllowedPracticePath,
  resolveAllowedWikiHosts,
  UrlAllowlistError,
} from '../src/url-allowlist';
import {
  sanitizeConstructorTemplateName,
  sanitizeWikiLinkText,
  sanitizeWikiNumber,
  sanitizeWikiPlain,
  sanitizeWikiTimeOrStatus,
} from '../src/wikitext-sanitize';
import { DRIVER_TO_CONSTRUCTOR_2026 } from '../src/season-roster-2026';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

function expectThrow(fn: () => void, label: string, expectedStatus?: number): void {
  try {
    fn();
    throw new Error(`Expected throw for ${label}`);
  } catch (e: any) {
    if (e?.message?.startsWith('Expected throw')) throw e;
    if (expectedStatus !== undefined) {
      assert(
        e?.status === expectedStatus,
        `${label}: expected status ${expectedStatus}, got ${e?.status}`,
      );
    }
    console.log(`PASS reject: ${label}`);
  }
}

// --- Publish titles edge cases ---
assert(isAllowedPublishTitle('2026 Chinese Sprint'), 'Sprint title allowed');
assert(
  isAllowedPublishTitle('Template:Career Results/2026 Australian Grand Prix'),
  'Career Results space',
);
assert(
  isAllowedPublishTitle('Template:Career_Results/2026_Australian_Grand_Prix'),
  'Career_Results underscore',
);
assert(isAllowedPublishTitle('Template:Latest_F1_News'), 'Latest_F1_News root');
assert(isAllowedPublishTitle('Template:Latest_F1_News/Events'), 'Latest_F1_News/Events');
assert(isAllowedPublishTitle('Template:Team Drivers/2026'), 'Team Drivers/2026');
assert(isAllowedPublishTitle('Template:Stats/Grand Chelems'), 'Stats/Grand Chelems');
assert(isAllowedPublishTitle('User:MyBot/sandbox'), 'User sandbox case-insensitive');

assert(!isAllowedPublishTitle(''), 'empty rejected');
assert(!isAllowedPublishTitle('   '), 'whitespace rejected');
assert(
  !isAllowedPublishTitle('2026 ' + 'A'.repeat(300) + ' Grand Prix'),
  'over 300 chars rejected',
);
assert(!isAllowedPublishTitle('2026 Test\nGrand Prix'), 'newline rejected');
assert(!isAllowedPublishTitle('2026 Test\rGrand Prix'), 'CR rejected');
assert(!isAllowedPublishTitle('2026 Test\0Grand Prix'), 'null byte rejected');
assert(!isAllowedPublishTitle('2026 Test#Section Grand Prix'), 'hash rejected');
assert(!isAllowedPublishTitle('2026 <script> Grand Prix'), 'angle brackets rejected');
assert(!isAllowedPublishTitle('2026 {{evil}} Grand Prix'), 'braces rejected');
assert(!isAllowedPublishTitle('2026 [[evil]] Grand Prix'), 'brackets rejected');
assert(!isAllowedPublishTitle('User:Bot/OtherPage'), 'non-sandbox user page rejected');
assert(
  !isAllowedPublishTitle('Template:Team Drivers/abcd'),
  'non-numeric team drivers year rejected',
);
assert(!isAllowedPublishTitle('Template:Stats/UnknownStat'), 'unknown stats template rejected');
assert(
  assertAllowedPublishTitle('  2026 Monaco Grand Prix  ') === '2026 Monaco Grand Prix',
  'trims valid title',
);
expectThrow(() => assertAllowedPublishTitle(123), 'non-string title', 400);
console.log('PASS: publish title edge cases');

// --- Publish text size ---
assert(
  assertPublishTextSize('x'.repeat(MAX_PUBLISH_WIKITEXT_CHARS)).length ===
    MAX_PUBLISH_WIKITEXT_CHARS,
  'exact max allowed',
);
expectThrow(() => assertPublishTextSize(''), 'empty text', 400);
expectThrow(() => assertPublishTextSize(null), 'null text', 400);
expectThrow(
  () => assertPublishTextSize('x'.repeat(MAX_PUBLISH_WIKITEXT_CHARS + 1)),
  'max+1 text',
  400,
);
console.log('PASS: publish text size');

// --- Stats template names ---
expectThrow(() => assertAllowedStatsTemplateNames([]), 'empty template array', 400);
expectThrow(() => assertAllowedStatsTemplateNames('Wins'), 'non-array templates', 400);
expectThrow(
  () => assertAllowedStatsTemplateNames(Array.from({ length: 22 }, () => 'Wins')),
  'too many templates',
  400,
);
assert(
  assertAllowedStatsTemplateNames(['Wins', 'Grand Chelems']).length === 2,
  'valid template list',
);
console.log('PASS: stats template names');

// --- resolvePublishCredentials edge cases ---
const devCreds = resolvePublishCredentials(
  { DEFAULT_WIKI_DOMAIN: 'f1.fandom.com' },
  { domain: 'f1.fandom.com', username: '  DevBot  ', password: 'pw' },
);
assert(
  devCreds.username === 'DevBot' && devCreds.domain === 'f1.fandom.com',
  'dev mode trims username',
);

expectThrow(
  () => resolvePublishCredentials({}, { domain: 'f1.fandom.com', username: '', password: 'pw' }),
  'dev mode missing username',
  401,
);
expectThrow(
  () => resolvePublishCredentials({}, { domain: 'f1.fandom.com', username: 'Bot', password: '' }),
  'dev mode missing password',
  401,
);
expectThrow(
  () =>
    resolvePublishCredentials(
      { WIKI_BOT_USERNAME: 'Bot', WIKI_BOT_PASSWORD: 'secret' },
      { domain: 'f1.fandom.com', username: '', password: '' },
    ),
  'configured bot missing client creds',
  401,
);
expectThrow(
  () =>
    resolvePublishCredentials(
      { DASHBOARD_OWNER_TOKEN: 'owner-123' },
      { domain: 'f1.fandom.com', username: 'Bot', password: 'pw', ownerToken: 'wrong' },
    ),
  'wrong owner token',
  403,
);
const withOwner = resolvePublishCredentials(
  { DASHBOARD_OWNER_TOKEN: 'owner-123', ALLOWED_WIKI_HOSTS: 'mirror.example.org' },
  { domain: 'mirror.example.org', username: 'Bot', password: 'pw', ownerToken: 'owner-123' },
);
assert(withOwner.domain === 'mirror.example.org', 'owner token + extra host allowed');
expectThrow(
  () => resolvePublishCredentials({}, { domain: 'evil.example', username: 'Bot', password: 'pw' }),
  'disallowed domain in creds',
  400,
);
console.log('PASS: resolvePublishCredentials');

// --- guardErrorResponse ---
const g1 = guardErrorResponse(new PublishGuardError('nope', 429));
assert(g1?.status === 429 && g1.error === 'nope', 'PublishGuardError mapped');
const g2 = guardErrorResponse(new UrlAllowlistError('bad url'));
assert(g2?.status === 400 && g2.error === 'bad url', 'UrlAllowlistError mapped');
assert(guardErrorResponse(new Error('generic')) === null, 'generic error returns null');
console.log('PASS: guardErrorResponse');

// --- url-allowlist extra checks ---
const apiHosts = new Set(['api.openf1.org']);
assert(
  assertAllowlistedHttpsUrl('https://api.openf1.org/v1/sessions?year=2026', apiHosts) ===
    'https://api.openf1.org/v1/sessions?year=2026',
  'valid OpenF1 URL',
);
// WHATWG URL normalizes both raw /../ and %2e%2e path segments before the href check
assert(
  assertAllowlistedHttpsUrl('https://api.openf1.org/v1/../admin', apiHosts) ===
    'https://api.openf1.org/admin',
  'raw /../ normalized by URL parser',
);
assert(
  assertAllowlistedHttpsUrl('https://api.openf1.org/v1/%2e%2e/admin', apiHosts) ===
    'https://api.openf1.org/admin',
  'encoded %2e%2e normalized by URL parser',
);
expectThrow(
  () => assertAllowlistedHttpsUrl('ftp://api.openf1.org/v1/sessions', apiHosts),
  'non-https scheme',
);
expectThrow(() => assertAllowlistedHttpsUrl('/v1/sessions', apiHosts), 'relative URL');
expectThrow(
  () => assertAllowlistedHttpsUrl('https://api.openf1.org:443/v1/sessions', apiHosts),
  'explicit port rejected',
);
assert(
  !isAllowedPracticePath('/en/results/2026/races/1279/../practice/1'),
  'practice traversal blocked',
);
assert(
  isAllowedPracticePath('/en/results/2026/races/1279/australia/practice/1'),
  'valid practice path',
);
const resolvedHosts = resolveAllowedWikiHosts({
  DEFAULT_WIKI_DOMAIN: 'https://bad-should-ignore.example',
  ALLOWED_WIKI_HOSTS: 'valid.example.org, bad:8080, path/host',
});
assert(
  resolvedHosts.has('f1.fandom.com') && resolvedHosts.has('valid.example.org'),
  'valid host added',
);
assert(!resolvedHosts.has('bad-should-ignore.example'), 'URL-shaped DEFAULT_WIKI_DOMAIN ignored');
assert(resolvedHosts.size === 2, 'malformed entries ignored');
assert(
  assertAllowlistedHostname('f1.fandom.com.', resolvedHosts) === 'f1.fandom.com',
  'trailing dot normalized',
);
console.log('PASS: url-allowlist extra checks');

// --- wikitext-sanitize extra checks ---
assert(sanitizeWikiPlain(null) === '', 'null sanitized to empty');
assert(sanitizeWikiPlain(undefined) === '', 'undefined sanitized to empty');
assert(sanitizeWikiPlain("A''B'''C|D{E}[F]\nG") === "A'B'CDEF G", 'strips wiki markup');
assert(sanitizeWikiPlain('a'.repeat(200), 50).length === 50, 'truncates to maxLen');
assert(sanitizeWikiLinkText('x'.repeat(120)).length === 80, 'link text truncated to 80');
assert(
  sanitizeConstructorTemplateName('Red Bull Racing!@#{{x}}') === 'Red Bull Racingx',
  'constructor fragment cleaned',
);
assert(sanitizeWikiNumber('44-A!@#123456789') === '44-A1234', 'number sanitized and capped at 8');
assert(
  sanitizeWikiTimeOrStatus('1:23.456 (+1.234) 107%') === '1:23.456 (+1.234) 107%',
  'keeps allowed time chars',
);
console.log('PASS: wikitext-sanitize extra checks');

// --- season-roster-2026 sanity ---
const rosterEntries = Object.entries(DRIVER_TO_CONSTRUCTOR_2026);
assert(rosterEntries.length >= 20, `expected >= 20 roster entries, got ${rosterEntries.length}`);
const validConstructors = new Set([
  'red_bull',
  'ferrari',
  'mercedes',
  'alpine',
  'mclaren',
  'williams',
  'rb',
  'aston_martin',
  'sauber',
  'haas',
  'cadillac',
]);
for (const [driverId, constructorId] of rosterEntries) {
  assert(/^[a-z_]+$/.test(driverId), `driverId format: ${driverId}`);
  assert(
    validConstructors.has(constructorId),
    `unexpected constructorId: ${constructorId} for ${driverId}`,
  );
}
console.log('PASS: season-roster-2026');

// --- enforcePublishRateLimit ---
async function testRateLimit(): Promise<void> {
  const req = new Request('https://example.com/api/publish', {
    headers: { 'CF-Connecting-IP': '203.0.113.10' },
  });

  // Missing KV is a no-op
  await enforcePublishRateLimit(undefined, req, 1);

  // Under limit increments and sets TTL
  const store = new Map<string, string>();
  let lastTtl: number | undefined;
  const kv = {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      store.set(key, value);
      lastTtl = opts?.expirationTtl;
    },
  };

  await enforcePublishRateLimit(kv, req, 2);
  await enforcePublishRateLimit(kv, req, 2);
  assert(lastTtl === 3700, `expected TTL 3700, got ${lastTtl}`);
  assert(Array.from(store.values())[0] === '2', 'counter incremented to 2');

  // At limit throws 429
  let got429 = false;
  try {
    await enforcePublishRateLimit(kv, req, 2);
  } catch (e: any) {
    got429 = e instanceof PublishGuardError && e.status === 429;
  }
  assert(got429, 'expected 429 when rate limit reached');

  // Different IP via X-Forwarded-For is independent
  const otherReq = new Request('https://example.com/api/publish', {
    headers: { 'X-Forwarded-For': '198.51.100.5, 10.0.0.1' },
  });
  await enforcePublishRateLimit(kv, otherReq, 2);
  assert(store.size === 2, 'separate bucket per IP');

  // Default limit constant sanity
  assert(PUBLISH_RATE_LIMIT_PER_HOUR === 40, 'default limit is 40/hr');

  // KV get failure fails open
  const brokenKv = {
    async get() {
      throw new Error('KV down');
    },
    async put() {
      throw new Error('KV down');
    },
  };
  await enforcePublishRateLimit(brokenKv, req, 1);
  console.log('PASS: enforcePublishRateLimit');
}

testRateLimit()
  .then(() => console.log('verify-publish-guard: all assertions passed'))
  .catch((err) => {
    console.error('FAIL:', err.message);
    process.exit(1);
  });
