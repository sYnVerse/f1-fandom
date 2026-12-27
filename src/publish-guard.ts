/**
 * Guards for dashboard wiki publish endpoints: domain/title allowlists,
 * credential binding to configured bot, size limits, and KV rate limiting.
 */
import {
  assertAllowlistedHostname,
  resolveAllowedWikiHosts,
  UrlAllowlistError,
} from './url-allowlist';

export class PublishGuardError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'PublishGuardError';
    this.status = status;
  }
}

/** Max wikitext bytes accepted from the dashboard publish APIs. */
export const MAX_PUBLISH_WIKITEXT_CHARS = 500_000;

/** Max dashboard publishes per client IP per rolling hour. */
export const PUBLISH_RATE_LIMIT_PER_HOUR = 40;

const ALLOWED_STATS_TEMPLATES = new Set([
  'Championships',
  'Distance',
  'DistanceLed',
  'Doubles',
  'Entries',
  'FastestLaps',
  'FrontRows',
  'Grand Chelems',
  'HatTricks',
  'Laps',
  'LapsLed',
  'Podiums',
  'Points',
  'Poles',
  'RacesLed',
  'SprintFastestLaps',
  'SprintPodiums',
  'SprintPoles',
  'SprintWins',
  'Starts',
  'Wins',
]);

const ALLOWED_TITLE_PATTERNS: readonly RegExp[] = [
  /^\d{4} .+ Grand Prix$/,
  /^\d{4} .+ Sprint$/,
  /^Template:Career Results\/.+$/,
  /^Template:Career_Results\/.+$/,
  /^Template:Latest_F1_News(\/.+)?$/,
  /^Template:Team Drivers\/\d{4}$/,
  // Sandbox drafts only (placeholder: User:Username/Sandbox)
  /^User:[^\/\n]+\/Sandbox$/i,
];

function isAllowedStatsTitle(title: string): boolean {
  if (!/^Template:Stats\/[A-Za-z0-9 _\-]+$/.test(title)) return false;
  const name = title.slice('Template:Stats/'.length);
  return ALLOWED_STATS_TEMPLATES.has(name);
}

/**
 * Titles the dashboard bot may edit. Matches cron/dashboard targets:
 * GP pages, Career/Stats/Latest templates, and User:.../Sandbox drafts.
 */
export function isAllowedPublishTitle(title: string): boolean {
  const t = title.trim();
  if (!t || t.length > 300) return false;
  if (/[\n\r\0#<>{}[\]]/.test(t)) return false;
  if (t === 'Template:Latest_Data') return true;
  if (isAllowedStatsTitle(t)) return true;
  return ALLOWED_TITLE_PATTERNS.some((pattern) => pattern.test(t));
}

export function assertAllowedPublishTitle(title: unknown): string {
  if (typeof title !== 'string' || !title.trim()) {
    throw new PublishGuardError('Page title is required');
  }
  const t = title.trim();
  if (!isAllowedPublishTitle(t)) {
    throw new PublishGuardError(
      'Page title is not in the allowlist of pages this bot may edit'
    );
  }
  return t;
}

export function assertPublishTextSize(text: unknown): string {
  if (typeof text !== 'string') {
    throw new PublishGuardError('Page text is required');
  }
  if (text.length === 0) {
    throw new PublishGuardError('Page text is required');
  }
  if (text.length > MAX_PUBLISH_WIKITEXT_CHARS) {
    throw new PublishGuardError(
      `Page text exceeds maximum length of ${MAX_PUBLISH_WIKITEXT_CHARS} characters`
    );
  }
  return text;
}

function assertStatsTemplateName(name: unknown): string {
  if (typeof name !== 'string' || !ALLOWED_STATS_TEMPLATES.has(name)) {
    throw new PublishGuardError(`Stats template not allowlisted: ${String(name)}`);
  }
  return name;
}

export function assertAllowedStatsTemplateNames(names: unknown): string[] {
  if (!Array.isArray(names) || names.length === 0) {
    throw new PublishGuardError('templatesToUpdate must be a non-empty array');
  }
  if (names.length > ALLOWED_STATS_TEMPLATES.size) {
    throw new PublishGuardError('Too many templates in one request');
  }
  return names.map(assertStatsTemplateName);
}

export interface PublishCredentialInput {
  domain?: unknown;
  username?: unknown;
  password?: unknown;
  ownerToken?: unknown;
}

export interface ResolvedPublishCredentials {
  domain: string;
  username: string;
  password: string;
}

interface PublishGuardEnv {
  DEFAULT_WIKI_DOMAIN?: string;
  ALLOWED_WIKI_HOSTS?: string;
  WIKI_BOT_USERNAME?: string;
  WIKI_BOT_PASSWORD?: string;
  DASHBOARD_OWNER_TOKEN?: string;
}

function assertOwnerToken(env: PublishGuardEnv, ownerToken: unknown): void {
  if (!env.DASHBOARD_OWNER_TOKEN) return;
  if (typeof ownerToken !== 'string' || ownerToken !== env.DASHBOARD_OWNER_TOKEN) {
    throw new PublishGuardError('Owner token required or invalid', 403);
  }
}

function resolveAllowedDomain(env: PublishGuardEnv, rawDomain: unknown): string {
  try {
    return assertAllowlistedHostname(rawDomain, resolveAllowedWikiHosts(env));
  } catch (e: any) {
    if (e instanceof UrlAllowlistError || e?.name === 'UrlAllowlistError') {
      throw new PublishGuardError(e.message, 400);
    }
    throw e;
  }
}

function extractRequiredClientCreds(input: PublishCredentialInput): { username: string; password: string } {
  const username = typeof input.username === 'string' ? input.username.trim() : '';
  const password = typeof input.password === 'string' ? input.password : '';
  if (!username || !password) {
    throw new PublishGuardError('Bot username and password required', 401);
  }
  return { username, password };
}

function matchConfiguredBot(
  env: PublishGuardEnv,
  clientCreds: { username: string; password: string }
): { username: string; password: string } {
  if (!env.WIKI_BOT_USERNAME || !env.WIKI_BOT_PASSWORD) {
    return clientCreds;
  }
  const matches =
    clientCreds.username === env.WIKI_BOT_USERNAME &&
    clientCreds.password === env.WIKI_BOT_PASSWORD;
  if (!matches) {
    throw new PublishGuardError(
      'Credentials must match the configured wiki bot account',
      401
    );
  }
  return {
    username: env.WIKI_BOT_USERNAME,
    password: env.WIKI_BOT_PASSWORD,
  };
}

/**
 * Bind dashboard publishes to the configured bot when secrets exist.
 * - Domain must be allowlisted.
 * - If WIKI_BOT_USERNAME / WIKI_BOT_PASSWORD are set, client credentials must match
 *   (prevents using this Worker as a proxy for arbitrary MediaWiki accounts).
 * - If DASHBOARD_OWNER_TOKEN is set, require a matching ownerToken (optional extra gate).
 * - When bot secrets are unset (local dev), client username/password are still required
 *   but title/domain/size limits still apply.
 */
export function resolvePublishCredentials(
  env: PublishGuardEnv,
  input: PublishCredentialInput
): ResolvedPublishCredentials {
  assertOwnerToken(env, input.ownerToken);
  const domain = resolveAllowedDomain(env, input.domain);
  const clientCreds = extractRequiredClientCreds(input);
  const resolved = matchConfiguredBot(env, clientCreds);
  return { domain, ...resolved };
}

function clientIp(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

/** Simple per-IP hourly publish budget stored in KV (no-op if KV missing). */
export async function enforcePublishRateLimit(
  kv: any,
  request: Request,
  limit = PUBLISH_RATE_LIMIT_PER_HOUR
): Promise<void> {
  if (!kv) return;

  const ip = clientIp(request);
  const hour = new Date().toISOString().slice(0, 13);
  const key = `publish_rate:${hour}:${ip}`;

  let count = 0;
  try {
    const raw = await kv.get(key);
    count = raw ? parseInt(raw, 10) || 0 : 0;
  } catch {
    return;
  }

  if (count >= limit) {
    throw new PublishGuardError('Publish rate limit exceeded; try again later', 429);
  }

  try {
    await kv.put(key, String(count + 1), { expirationTtl: 3700 });
  } catch {
    // Ignore KV put failures — do not block publishes on accounting errors.
  }
}

export function guardErrorResponse(
  e: any
): { error: string; status: number } | null {
  if (e instanceof PublishGuardError || e?.name === 'PublishGuardError') {
    return { error: e.message, status: e.status || 400 };
  }
  if (e instanceof UrlAllowlistError || e?.name === 'UrlAllowlistError') {
    return { error: e.message, status: 400 };
  }
  return null;
}
