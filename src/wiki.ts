import {
  assertAllowlistedHostname,
  DEFAULT_ALLOWED_WIKI_HOSTS as ALLOWLIST_DEFAULT_WIKI_HOSTS,
  resolveAllowedWikiHosts as resolveAllowlistWikiHosts,
  UrlAllowlistError,
} from './url-allowlist';
import {
  findSectionRanges,
  splitLines,
  stripLeadingHeadingFromContent,
  stripWikiComments,
  stripWikiTemplates,
} from './wikitext-parse';
import {
  bufferApiLog,
  clearEditFailures,
  EditBlockedError,
  isEditBlocked,
  MAX_EDIT_FAILURES,
  PendingWikiEdit,
  recordEditFailure,
  savePendingWikiEdit,
} from './kv-ops';

export const WIKI_EDIT_RETRY_DELAY_MS = 10_000;

export type WikiEditResult = 'published' | 'deferred';

export interface EditPageRetryOptions {
  /** When true (default if session has KV), persist the edit after a second failure. */
  persistOnFailure?: boolean;
  /** Metadata stored with a deferred edit for post-replay sync bookkeeping. */
  meta?: Pick<PendingWikiEdit, 'gpRound' | 'gpSections' | 'syncKeys'>;
  /** Override retry delay (used by tests). */
  retryDelayMs?: number;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface WikiConfig {
  domain: string; // e.g. f1.fandom.com
  username: string;
  botPassword?: string; // BotPassword generated on Special:BotPasswords
  apiEndpoint?: string; // Optional proxy endpoint url
  proxySecret?: string; // Optional secret token for proxy
  kvState?: any; // Cloudflare KV state binding for logging
}

export interface WikiSession {
  cookies: string;
  csrfToken: string;
  proxySecret?: string;
  kvState?: any;
}

/** Default F1 Fandom hosts the public wiki read APIs may contact. */
export const DEFAULT_ALLOWED_WIKI_HOSTS: readonly string[] = ALLOWLIST_DEFAULT_WIKI_HOSTS;

export class WikiDomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WikiDomainError';
  }
}

export interface WikiHostAllowlistEnv {
  DEFAULT_WIKI_DOMAIN?: string;
  ALLOWED_WIKI_HOSTS?: string;
}

/**
 * Build the allowlist from the built-in F1 Fandom host, optional DEFAULT_WIKI_DOMAIN,
 * and optional comma-separated ALLOWED_WIKI_HOSTS (Cloudflare vars/secrets).
 */
export function resolveAllowedWikiHosts(env?: WikiHostAllowlistEnv): Set<string> {
  return resolveAllowlistWikiHosts(env);
}

/**
 * Strictly parse a client-supplied wiki domain to an allowlisted hostname.
 * https only, exact host match, no userinfo/ports/IPs/paths/suffix lookalikes.
 */
export function assertAllowedWikiDomain(
  rawDomain: unknown,
  allowedHosts: ReadonlySet<string>,
): string {
  try {
    return assertAllowlistedHostname(rawDomain, allowedHosts);
  } catch (e: any) {
    if (e instanceof UrlAllowlistError || e?.name === 'UrlAllowlistError') {
      throw new WikiDomainError(
        e.message
          .replace(/^URL/, 'Wiki domain')
          .replace(/^Value/, 'Wiki domain')
          .replace(/^Host/, 'Wiki domain'),
      );
    }
    throw e;
  }
}

function isSameOriginRedirectTarget(next: URL, cur: URL): boolean {
  return (
    next.protocol === cur.protocol &&
    next.hostname.toLowerCase() === cur.hostname.toLowerCase() &&
    next.username === '' &&
    next.password === '' &&
    next.port === cur.port
  );
}

function resolveRedirectUrl(res: Response, current: string): string {
  const location = res.headers.get('Location');
  if (!location) {
    throw new Error(`Redirect without Location (HTTP ${res.status})`);
  }
  const next = new URL(location, current);
  if (!isSameOriginRedirectTarget(next, new URL(current))) {
    throw new Error('Redirect to non-allowlisted host rejected');
  }
  return next.href;
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

/** Fetch while allowing only same-host redirects (blocks redirect-based SSRF). */
async function fetchWithSameHostRedirects(
  url: string,
  init: RequestInit = {},
  maxRedirects = 3,
): Promise<Response> {
  let current = url;
  for (let i = 0; i <= maxRedirects; i++) {
    const res = await fetch(current, { ...init, redirect: 'manual' });
    if (!isRedirectStatus(res.status)) return res;
    current = resolveRedirectUrl(res, current);
  }
  throw new Error('Too many redirects');
}

// Get the MediaWiki API URL
function getApiUrl(domain: string, apiEndpoint?: string): string {
  if (apiEndpoint) return apiEndpoint;
  const cleanDomain = domain.replace(/^(https?:\/\/)?/, 'https://');
  return `${cleanDomain}/api.php`;
}

interface WikiApiLogEntry {
  kv: any;
  action: string;
  method: string;
  url: string;
  success: boolean;
  errorReason?: string;
}

// Helper to log wiki API calls into Cloudflare KV (buffered per worker invocation)
async function logApiCall(entry: WikiApiLogEntry): Promise<void> {
  if (!entry.kv) return;
  try {
    bufferApiLog({
      action: entry.action,
      method: entry.method,
      url: entry.url,
      success: entry.success,
      errorReason: entry.errorReason || null,
    });
  } catch (e: any) {
    console.error('Failed to buffer wiki API call log:', e.message);
  }
}

function buildWikiHeaders(options: {
  cookies?: string;
  proxySecret?: string;
  contentType?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options.contentType) headers['Content-Type'] = options.contentType;
  if (options.cookies) headers['Cookie'] = options.cookies;
  if (options.proxySecret) headers['X-Proxy-Secret'] = options.proxySecret;
  return headers;
}

function extractCookiesFromResponse(res: Response): string {
  if (typeof (res.headers as any).getSetCookie === 'function') {
    return (res.headers as any)
      .getSetCookie()
      .map((c: string) => c.split(';')[0])
      .join('; ');
  }
  const setCookie = res.headers.get('set-cookie');
  return setCookie ? setCookie.split(';')[0] : '';
}

async function loggedWikiFetch(
  kvState: any,
  action: string,
  method: 'GET' | 'POST',
  url: string,
  init: RequestInit,
  inspectSuccess?: (res: Response) => Promise<{ ok: boolean; reason?: string }>,
): Promise<Response> {
  let success = false;
  let errorReason = '';
  try {
    const res = await fetch(url, init);
    success = res.ok;
    if (!res.ok) {
      errorReason = `HTTP ${res.status}`;
    } else if (inspectSuccess) {
      const check = await inspectSuccess(res.clone());
      success = check.ok;
      errorReason = check.reason || '';
    }
    return res;
  } catch (e: any) {
    errorReason = e.message;
    throw e;
  } finally {
    if (kvState) {
      await logApiCall({ kv: kvState, action, method, url, success, errorReason });
    }
  }
}

async function ensureOkJson(res: Response, failureLabel: string): Promise<any> {
  if (!res.ok) {
    const errorText = await res.text().catch(() => '');
    throw new Error(`${failureLabel} (HTTP ${res.status}): ${errorText}`);
  }
  return res.json() as Promise<any>;
}

async function fetchMediaWikiToken(
  config: WikiConfig,
  apiUrl: string,
  tokenType: 'login' | 'csrf',
  cookies = '',
): Promise<{ token: string; res: Response }> {
  const url = `${apiUrl}?action=query&meta=tokens&type=${tokenType}&format=json`;
  const headers = buildWikiHeaders({ cookies, proxySecret: config.proxySecret });
  const label = tokenType === 'login' ? 'Get Login Token' : 'Get CSRF Token';
  const res = await loggedWikiFetch(config.kvState, label, 'GET', url, { headers });
  const data = await ensureOkJson(res, `Get ${tokenType} token request failed`);
  const token =
    tokenType === 'login' ? data?.query?.tokens?.logintoken : data?.query?.tokens?.csrftoken;
  if (!token) {
    throw new Error(
      `${tokenType === 'login' ? 'Login' : 'CSRF'} token not found in MediaWiki response. Response: ${JSON.stringify(data)}`,
    );
  }
  return { token, res };
}

function inspectLoginResponseData(data: any): { ok: boolean; reason?: string } {
  const login = data?.login;
  if (login?.result === 'Success') return { ok: true };
  return { ok: false, reason: login?.reason || login?.result };
}

function formatLoginFailureMessage(loginData: any): string {
  const login = loginData?.login;
  return login?.reason || login?.result || JSON.stringify(loginData);
}

async function submitBotCredentials(
  config: WikiConfig,
  apiUrl: string,
  loginToken: string,
  cookies: string,
): Promise<Response> {
  const body = new URLSearchParams({
    action: 'login',
    lgname: config.username,
    lgpassword: config.botPassword || '',
    lgtoken: loginToken,
    format: 'json',
  }).toString();

  const headers = buildWikiHeaders({
    contentType: 'application/x-www-form-urlencoded',
    cookies,
    proxySecret: config.proxySecret,
  });

  const res = await loggedWikiFetch(
    config.kvState,
    'Submit Bot Credentials',
    'POST',
    apiUrl,
    { method: 'POST', headers, body },
    async (cloned) => inspectLoginResponseData(await cloned.json()),
  );

  const loginData = await ensureOkJson(res, 'Bot credentials submission failed');
  if (loginData?.login?.result !== 'Success') {
    throw new Error(`Wiki login failed: ${formatLoginFailureMessage(loginData)}`);
  }
  return res;
}

// Log in and return session cookies and CSRF token
export async function loginToWiki(config: WikiConfig): Promise<WikiSession> {
  if (!config.username || !config.botPassword) {
    throw new Error('Bot username or password not provided.');
  }
  const apiUrl = getApiUrl(config.domain, config.apiEndpoint);
  const { token: loginToken, res: tokenRes } = await fetchMediaWikiToken(config, apiUrl, 'login');
  const initialCookies = extractCookiesFromResponse(tokenRes);

  const loginRes = await submitBotCredentials(config, apiUrl, loginToken, initialCookies);
  const cookies = [initialCookies, extractCookiesFromResponse(loginRes)].filter(Boolean).join('; ');
  const { token: csrfToken } = await fetchMediaWikiToken(config, apiUrl, 'csrf', cookies);

  return {
    cookies,
    csrfToken,
    proxySecret: config.proxySecret,
    kvState: config.kvState,
  };
}

export interface WikiPageContent {
  exists: boolean;
  content: string;
  pageId: number;
}

function extractFirstRevisionContent(page: any): string {
  const revisions = page?.revisions;
  return Array.isArray(revisions) ? revisions[0]?.['*'] || '' : '';
}

function parsePageContentResponse(data: any): WikiPageContent {
  const pages = data?.query?.pages;
  if (!pages) return { exists: false, content: '', pageId: -1 };
  const pageId = Object.keys(pages)[0];
  if (pageId === '-1') return { exists: false, content: '', pageId: -1 };
  return {
    exists: true,
    content: extractFirstRevisionContent(pages[pageId]),
    pageId: parseInt(pageId, 10),
  };
}

// Fetch the page content
export async function getPageContent(
  domain: string,
  title: string,
  cookies?: string,
  apiEndpoint?: string,
  proxySecret?: string,
  _kvState?: any,
): Promise<WikiPageContent> {
  const apiUrl = getApiUrl(domain, apiEndpoint);
  const params = new URLSearchParams({
    action: 'query',
    prop: 'revisions',
    titles: title,
    rvprop: 'content',
    format: 'json',
  });
  const headers = buildWikiHeaders({ cookies, proxySecret });
  const res = await fetchWithSameHostRedirects(`${apiUrl}?${params.toString()}`, { headers });
  return parsePageContentResponse(await ensureOkJson(res, 'Get page content request failed'));
}

function formatEditSummary(summary: string): string {
  const plug = '(https://christran.io/f1)';
  return summary.trimEnd().endsWith(plug) ? summary : `${summary} ${plug}`;
}

async function recordEditAttemptOutcome(
  kvState: any,
  title: string,
  succeeded: boolean,
): Promise<void> {
  if (!kvState) return;
  if (succeeded) {
    await clearEditFailures(kvState, title);
  } else {
    await recordEditFailure(kvState, title);
  }
}

function getEditFailureDetail(editData: any): unknown {
  if (!editData) return undefined;
  return editData.edit?.reason || editData.error || editData.edit;
}

function inspectEditResponseData(editData: any): { ok: boolean; reason?: string } {
  if (editData?.edit?.result === 'Success') return { ok: true };
  const detail = getEditFailureDetail(editData);
  return { ok: false, reason: typeof detail === 'string' ? detail : JSON.stringify(detail) };
}

function assertEditSucceeded(editData: any): void {
  const check = inspectEditResponseData(editData);
  if (!check.ok) {
    throw new Error(`Wiki edit failed: ${check.reason}`);
  }
}

interface DeferredEditPayload {
  domain: string;
  session: WikiSession;
  title: string;
  text: string;
  summary: string;
  apiEndpoint?: string;
  options?: EditPageRetryOptions;
}

// Edit a wiki page (whole page or section replacement)
export async function editPage(
  domain: string,
  session: WikiSession,
  title: string,
  text: string,
  summary: string,
  apiEndpoint?: string,
): Promise<void> {
  if (session.kvState && (await isEditBlocked(session.kvState, title))) {
    throw new EditBlockedError(title, MAX_EDIT_FAILURES);
  }

  const apiUrl = getApiUrl(domain, apiEndpoint);
  const body = new URLSearchParams({
    action: 'edit',
    title,
    text,
    summary: formatEditSummary(summary),
    token: session.csrfToken,
    format: 'json',
    bot: '1',
  }).toString();
  const headers = buildWikiHeaders({
    contentType: 'application/x-www-form-urlencoded',
    cookies: session.cookies,
    proxySecret: session.proxySecret,
  });

  let succeeded = false;
  try {
    const res = await loggedWikiFetch(
      session.kvState,
      `Edit Page: ${title}`,
      'POST',
      apiUrl,
      { method: 'POST', headers, body },
      async (cloned) => inspectEditResponseData(await cloned.json()),
    );
    assertEditSucceeded(await ensureOkJson(res, 'Edit page request failed'));
    succeeded = true;
  } finally {
    await recordEditAttemptOutcome(session.kvState, title, succeeded);
  }
}

async function persistDeferredWikiEdit(payload: DeferredEditPayload): Promise<void> {
  await savePendingWikiEdit(payload.session.kvState, {
    title: payload.title,
    text: payload.text,
    summary: payload.summary,
    domain: payload.domain,
    apiEndpoint: payload.apiEndpoint ?? null,
    gpRound: payload.options?.meta?.gpRound,
    gpSections: payload.options?.meta?.gpSections,
    syncKeys: payload.options?.meta?.syncKeys,
    savedAt: new Date().toISOString(),
  });
  // Pending KV replay is the durable retry path — don't let the short
  // consecutive-failure circuit breaker block future cron replays.
  await clearEditFailures(payload.session.kvState, payload.title);
}

async function tryEditOnce(
  payload: DeferredEditPayload,
): Promise<{ ok: true } | { ok: false; error: any }> {
  try {
    await editPage(
      payload.domain,
      payload.session,
      payload.title,
      payload.text,
      payload.summary,
      payload.apiEndpoint,
    );
    return { ok: true };
  } catch (error: any) {
    if (error instanceof EditBlockedError) throw error;
    return { ok: false, error };
  }
}

async function handleExhaustedEditRetry(
  payload: DeferredEditPayload,
  error: any,
): Promise<WikiEditResult> {
  console.error(`Edit failed again for "${payload.title}" (${error?.message || error}).`);
  const persistOnFailure = payload.options?.persistOnFailure ?? Boolean(payload.session.kvState);
  if (persistOnFailure && payload.session.kvState) {
    await persistDeferredWikiEdit(payload);
    return 'deferred';
  }
  throw error;
}

async function runEditWithSingleRetry(payload: DeferredEditPayload): Promise<WikiEditResult> {
  const first = await tryEditOnce(payload);
  if (first.ok) return 'published';

  const delayMs = payload.options?.retryDelayMs ?? WIKI_EDIT_RETRY_DELAY_MS;
  const firstMsg = first.error?.message || first.error;
  console.warn(
    `Edit failed for "${payload.title}" (${firstMsg}). Retrying in ${delayMs / 1000}s...`,
  );
  await sleep(delayMs);

  const second = await tryEditOnce(payload);
  return second.ok ? 'published' : handleExhaustedEditRetry(payload, second.error);
}

/**
 * Attempt a wiki edit, retry once after 10s on failure, then optionally persist
 * the full edit payload to KV for an immediate replay on the next cron run.
 */
export async function editPageWithRetry(
  domain: string,
  session: WikiSession,
  title: string,
  text: string,
  summary: string,
  apiEndpoint?: string,
  options?: EditPageRetryOptions,
): Promise<WikiEditResult> {
  return runEditWithSingleRetry({ domain, session, title, text, summary, apiEndpoint, options });
}

export function replaceSectionWikitext(
  fullText: string,
  header: string,
  newContent: string,
): string {
  const cleanHeader = header.trim();
  const strippedContent = stripLeadingHeadingFromContent(newContent);
  const lines = splitLines(fullText);
  const ranges = findSectionRanges(fullText, cleanHeader);

  if (ranges.length === 0) {
    return `${fullText.trim()}\n\n${cleanHeader}\n${strippedContent}\n`;
  }

  let result: string[] = [];
  let cursor = 0;

  for (let i = 0; i < ranges.length; i++) {
    const { startLine, endLine, headingLine } = ranges[i];
    result.push(...lines.slice(cursor, startLine));

    if (i === 0) {
      result.push(headingLine, strippedContent, '');
    } else {
      console.log(`Removing duplicate section heading: "${headingLine.trim()}"`);
    }

    cursor = endLine;
  }

  result.push(...lines.slice(cursor));
  return result.join('\n');
}

export function getSectionContent(fullText: string, header: string): string {
  const ranges = findSectionRanges(fullText, header.trim());
  if (ranges.length === 0) return '';

  const lines = splitLines(fullText);
  const { startLine, endLine } = ranges[0];
  return lines.slice(startLine + 1, endLine).join('\n');
}

export function isSectionEmptyOrPlaceholder(sectionContent: string): boolean {
  const text = stripWikiTemplates(stripWikiComments(sectionContent))
    .replace(/Images and Videos:\s*/gi, '')
    .replace(/References:\s*/gi, '')
    .replace(/<references\s*\/>/gi, '')
    .trim()
    .toLowerCase();
  return text === '' || text === 'tba' || text === 'tbd';
}
