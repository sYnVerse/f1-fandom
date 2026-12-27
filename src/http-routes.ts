import { frontendHtml } from './frontend-html';
import {
  F1ApiContext,
  fetchOfficialRaceName,
  getConstructorStandings,
  getDriversForRaceWithFallback,
  getDriverStandings,
  getF1RacingKey,
  getPracticeSessionWithFallback,
  getQualifyingResult,
  getRaceResult,
  getSchedule,
  mapDriverNames,
  parsePracticeHTML,
  PracticeSessionData,
  scrapePracticeSession,
} from './f1-api';
import {
  generateBlankGPWikitext,
  generateGridWikitext,
  generatePracticeWikitext,
  generateQualifyingWikitext,
  generateRaceWikitext,
  generateStandingsWikitext,
} from './wikitext-generator';
import {
  assertAllowedWikiDomain,
  editPage,
  getPageContent,
  loginToWiki,
  replaceSectionWikitext,
  resolveAllowedWikiHosts,
  WikiDomainError,
} from './wiki';
import { assertAllowedPracticeSessionUrl, UrlAllowlistError } from './url-allowlist';
import {
  assertAllowedPublishTitle,
  assertAllowedStatsTemplateNames,
  assertPublishTextSize,
  enforcePublishRateLimit,
  guardErrorResponse,
  resolvePublishCredentials,
} from './publish-guard';
import { get2026CumulativeStats, updateCorrectionText, updateTemplateContent } from './stats';
import { getStatsF1Results, verifyResults } from './statsf1';

const STATS_PREVIEW_TEMPLATES = [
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
];

export function corsResponse(
  body: string | object,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  const defaultHeaders: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };
  const emptyBody = status === 204 || status === 205 || status === 304;
  const responseBody = emptyBody ? null : typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(responseBody, { status, headers: { ...defaultHeaders, ...headers } });
}

function isLocalhostHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

async function verifyTurnstile(
  token: string,
  secretKey: string | undefined,
  request: Request,
): Promise<boolean> {
  if (isLocalhostHost(new URL(request.url).hostname)) {
    console.log('Bypassing Turnstile verification on localhost.');
    return true;
  }
  if (!secretKey) {
    console.warn('TURNSTILE_SECRET_KEY is not set. Bypassing Turnstile verification.');
    return true;
  }
  if (!token) return false;

  try {
    const verifyBody = new FormData();
    verifyBody.append('secret', secretKey);
    verifyBody.append('response', token);
    verifyBody.append('remoteip', request.headers.get('CF-Connecting-IP') || '');
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: verifyBody,
    });
    const result = (await res.json()) as { success: boolean };
    return result.success;
  } catch (e) {
    console.error('Turnstile verification error:', e);
    return false;
  }
}

async function requireValidTurnstile(
  token: string,
  env: any,
  request: Request,
): Promise<Response | null> {
  const ok = await verifyTurnstile(token, env.TURNSTILE_SECRET_KEY, request);
  return ok ? null : corsResponse({ error: 'CAPTCHA verification failed. Please try again.' }, 403);
}

function handleFrontend(env: any): Response {
  const siteKey = env.TURNSTILE_SITE_KEY || '0x4AAAAAABoDGtBnq2BXlSqW';
  return new Response(frontendHtml.replace('__TURNSTILE_SITE_KEY__', siteKey), {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

async function handleSchedule(url: URL, apiCtx: F1ApiContext): Promise<Response> {
  const yearStr = url.searchParams.get('year');
  if (!yearStr) return corsResponse({ error: 'Year parameter required' }, 400);
  const schedule = await getSchedule(parseInt(yearStr, 10), apiCtx);
  return corsResponse({ schedule });
}

async function handleGenerateBlankGp(url: URL, apiCtx: F1ApiContext): Promise<Response> {
  const yearStr = url.searchParams.get('year');
  const roundStr = url.searchParams.get('round');
  if (!yearStr || !roundStr) {
    return corsResponse({ error: 'Year and round parameters required' }, 400);
  }
  const year = parseInt(yearStr, 10);
  const round = parseInt(roundStr, 10);
  const schedule = await getSchedule(year, apiCtx);
  const race = schedule.find((r) => parseInt(r.round, 10) === round);
  if (!race) return corsResponse({ error: `Round ${round} not found in schedule` }, 404);

  const drivers = await getDriversForRaceWithFallback(year, round, apiCtx);
  const officialName = await fetchOfficialRaceName(year, getF1RacingKey(race.raceName)).catch(
    () => null,
  );
  return corsResponse({ wikitext: generateBlankGPWikitext(race, drivers, officialName) });
}

async function fetchStandingsForRaceData(year: number, round: number, apiCtx: F1ApiContext) {
  const fetchPrev = round > 1;
  const [currentDrivers, prevDrivers, currentConstructors, prevConstructors] = await Promise.all([
    getDriverStandings(year, round, apiCtx).catch(() => []),
    fetchPrev
      ? getDriverStandings(year, round - 1, apiCtx).catch(() => null)
      : Promise.resolve(null),
    getConstructorStandings(year, round, apiCtx).catch(() => []),
    fetchPrev
      ? getConstructorStandings(year, round - 1, apiCtx).catch(() => null)
      : Promise.resolve(null),
  ]);
  return { currentDrivers, prevDrivers, currentConstructors, prevConstructors };
}

async function fetchRaceDataPayloads(year: number, round: number, apiCtx: F1ApiContext) {
  const [drivers, raceResults, qualiResults, sprintResults, standings] = await Promise.all([
    getDriversForRaceWithFallback(year, round, apiCtx),
    getRaceResult(year, round, false, apiCtx).catch(() => []),
    getQualifyingResult(year, round, apiCtx).catch(() => []),
    getRaceResult(year, round, true, apiCtx).catch(() => []),
    fetchStandingsForRaceData(year, round, apiCtx),
  ]);
  return { drivers, raceResults, qualiResults, sprintResults, ...standings };
}

function buildRaceDataWikitexts(data: Awaited<ReturnType<typeof fetchRaceDataPayloads>>) {
  return {
    grid: generateGridWikitext(data.qualiResults),
    qualifying: generateQualifyingWikitext(data.qualiResults),
    race: generateRaceWikitext(data.raceResults, false),
    sprint:
      data.sprintResults.length > 0
        ? generateRaceWikitext(data.sprintResults, true)
        : 'No sprint data available for this round.',
    standings: generateStandingsWikitext(
      data.currentDrivers,
      data.prevDrivers,
      data.currentConstructors,
      data.prevConstructors,
    ),
  };
}

async function handleRaceData(url: URL, apiCtx: F1ApiContext): Promise<Response> {
  const yearStr = url.searchParams.get('year');
  const roundStr = url.searchParams.get('round');
  if (!yearStr || !roundStr) {
    return corsResponse({ error: 'Year and round parameters required' }, 400);
  }
  const data = await fetchRaceDataPayloads(parseInt(yearStr, 10), parseInt(roundStr, 10), apiCtx);
  return corsResponse({ drivers: data.drivers, wikitexts: buildRaceDataWikitexts(data) });
}

interface PracticeSessionFetchArgs {
  yr: number;
  rd: number;
  race: any;
  drivers: any[];
  apiCtx: F1ApiContext;
}

async function fetchSinglePracticeSession(args: PracticeSessionFetchArgs, sessionNum: 1 | 2 | 3) {
  const raceName = args.race?.raceName || 'Grand Prix';
  const res = await getPracticeSessionWithFallback(
    args.yr,
    args.rd,
    raceName,
    args.race,
    sessionNum,
    args.drivers,
    args.apiCtx,
  ).catch(() => null);
  return res?.data ?? null;
}

async function fetchPracticeSessionsForRace(args: PracticeSessionFetchArgs) {
  const [fp1, fp2, fp3] = await Promise.all([
    fetchSinglePracticeSession(args, 1),
    fetchSinglePracticeSession(args, 2),
    fetchSinglePracticeSession(args, 3),
  ]);
  return { fp1, fp2, fp3 };
}

async function fetchPracticeSessionsByUrl(
  fp1Url: string,
  drivers: any[],
): Promise<{
  fp1: Record<string, PracticeSessionData> | null;
  fp2: Record<string, PracticeSessionData> | null;
  fp3: Record<string, PracticeSessionData> | null;
}> {
  const safeFp1Url = assertAllowedPracticeSessionUrl(fp1Url);
  const fp2Url = safeFp1Url.replace('/practice/1', '/practice/2');
  const fp3Url = safeFp1Url.replace('/practice/1', '/practice/3');
  const [fp1Fetch, fp2Fetch, fp3Fetch] = await Promise.all([
    scrapePracticeSession(safeFp1Url, drivers).catch(() => null),
    scrapePracticeSession(fp2Url, drivers).catch(() => null),
    scrapePracticeSession(fp3Url, drivers).catch(() => null),
  ]);
  return { fp1: fp1Fetch?.data ?? null, fp2: fp2Fetch?.data ?? null, fp3: fp3Fetch?.data ?? null };
}

async function loadPracticeSessionsFromRequest(
  body: any,
  drivers: any[],
  apiCtx: F1ApiContext,
): Promise<
  | {
      ok: true;
      sessions: {
        fp1: Record<string, PracticeSessionData> | null;
        fp2: Record<string, PracticeSessionData> | null;
        fp3: Record<string, PracticeSessionData> | null;
      };
    }
  | { ok: false; response: Response }
> {
  const yr = parseInt(body.year, 10);
  const rd = parseInt(body.round, 10);
  const schedule = await getSchedule(yr, apiCtx).catch(() => []);
  const race = schedule.find((r) => parseInt(r.round, 10) === rd);
  if (!race && !body.url) {
    return {
      ok: false,
      response: corsResponse(
        { error: 'Practice URL required when race schedule is unavailable' },
        400,
      ),
    };
  }
  const sessions = race
    ? await fetchPracticeSessionsForRace({ yr, rd, race, drivers, apiCtx })
    : await fetchPracticeSessionsByUrl(body.url, drivers);
  return { ok: true, sessions };
}

async function validatePracticeRequest(
  request: Request,
  env: any,
  body: any,
): Promise<Response | null> {
  if (!body.fallbackOnly) {
    const blocked = await requireValidTurnstile(body.turnstileToken, env, request);
    if (blocked) return blocked;
  }
  if (!body.year || !body.round) {
    return corsResponse({ error: 'Year and round parameters required' }, 400);
  }
  return null;
}

async function resolvePracticeScrapeResponse(
  body: any,
  drivers: any[],
  qualiResults: any,
  apiCtx: F1ApiContext,
): Promise<Response> {
  if (body.fallbackOnly) {
    return corsResponse({ wikitext: generatePracticeWikitext({ drivers, qualiResults }) });
  }
  if (body.pastedHtml) {
    const mapped = mapDriverNames(parsePracticeHTML(body.pastedHtml), drivers);
    return corsResponse({
      wikitext: generatePracticeWikitext({ drivers, qualiResults, fp1: mapped }),
      fp1: mapped,
    });
  }
  const loaded = await loadPracticeSessionsFromRequest(body, drivers, apiCtx);
  if (!loaded.ok) return loaded.response;
  const wikitext = generatePracticeWikitext({
    drivers,
    qualiResults,
    fp1: loaded.sessions.fp1,
    fp2: loaded.sessions.fp2,
    fp3: loaded.sessions.fp3,
  });
  return corsResponse({ wikitext, ...loaded.sessions });
}

async function handleScrapePractice(
  request: Request,
  env: any,
  apiCtx: F1ApiContext,
): Promise<Response> {
  const body = (await request.json()) as any;
  const invalid = await validatePracticeRequest(request, env, body);
  if (invalid) return invalid;

  const yr = parseInt(body.year, 10);
  const rd = parseInt(body.round, 10);
  const drivers = await getDriversForRaceWithFallback(yr, rd, apiCtx);
  const qualiResults = await getQualifyingResult(yr, rd, apiCtx).catch(() => null);

  try {
    return await resolvePracticeScrapeResponse(body, drivers, qualiResults, apiCtx);
  } catch (e: any) {
    if (e instanceof UrlAllowlistError || e?.name === 'UrlAllowlistError') {
      return corsResponse({ error: e.message }, 400);
    }
    throw e;
  }
}

function validateWikiDomainOrResponse(
  domain: unknown,
  env: any,
): { ok: true; domain: string } | { ok: false; response: Response } {
  try {
    return { ok: true, domain: assertAllowedWikiDomain(domain, resolveAllowedWikiHosts(env)) };
  } catch (e: any) {
    if (e instanceof WikiDomainError || e?.name === 'WikiDomainError') {
      return { ok: false, response: corsResponse({ error: e.message }, 400) };
    }
    throw e;
  }
}

async function handleWikiRead(
  request: Request,
  env: any,
  includeContent: boolean,
): Promise<Response> {
  const { domain, title } = (await request.json()) as any;
  if (!domain || !title) return corsResponse({ error: 'Domain and title required' }, 400);

  const check = validateWikiDomainOrResponse(domain, env);
  if (!check.ok) return check.response;

  const pageInfo = await getPageContent(
    check.domain,
    title,
    undefined,
    env.WIKI_API_ENDPOINT,
    env.PROXY_SECRET,
    env.F1_WIKI_STATE,
  );
  return corsResponse(
    includeContent
      ? { exists: pageInfo.exists, content: pageInfo.content }
      : { exists: pageInfo.exists },
  );
}

function hasLoginCredentials(body: any): boolean {
  return Boolean(body.domain) && Boolean(body.username) && Boolean(body.password);
}

async function handleWikiLoginTest(request: Request, env: any): Promise<Response> {
  const body = (await request.json()) as any;
  const blocked = await requireValidTurnstile(body.turnstileToken, env, request);
  if (blocked) return blocked;
  if (!hasLoginCredentials(body)) {
    return corsResponse({ error: 'Domain, username, and password required' }, 400);
  }

  try {
    await loginToWiki({
      domain: body.domain,
      username: body.username,
      botPassword: body.password,
      apiEndpoint: env.WIKI_API_ENDPOINT,
      proxySecret: env.PROXY_SECRET,
      kvState: env.F1_WIKI_STATE,
    });
    return corsResponse({ success: true });
  } catch (e: any) {
    return corsResponse({ success: false, error: e.message }, 401);
  }
}

function handleGuardedError(e: any): Response {
  const guarded = guardErrorResponse(e);
  if (guarded) return corsResponse({ success: false, error: guarded.error }, guarded.status);
  return corsResponse({ success: false, error: e.message }, 500);
}

function resolveFinalPublishText(body: any, safeText: string): string {
  if (!body.sectionHeader) return safeText;
  const baseText = typeof body.currentFullText === 'string' ? body.currentFullText : '';
  const merged = replaceSectionWikitext(baseText, body.sectionHeader, safeText);
  assertPublishTextSize(merged);
  return merged;
}

async function loginForPublish(env: any, request: Request, body: any) {
  await enforcePublishRateLimit(env.F1_WIKI_STATE, request);
  const creds = resolvePublishCredentials(env, {
    domain: body.domain,
    username: body.username,
    password: body.password,
    ownerToken: body.ownerToken,
  });
  const session = await loginToWiki({
    domain: creds.domain,
    username: creds.username,
    botPassword: creds.password,
    apiEndpoint: env.WIKI_API_ENDPOINT,
    proxySecret: env.PROXY_SECRET,
    kvState: env.F1_WIKI_STATE,
  });
  return { creds, session };
}

async function handlePublish(request: Request, env: any): Promise<Response> {
  const body = (await request.json()) as any;
  const blocked = await requireValidTurnstile(body.turnstileToken, env, request);
  if (blocked) return blocked;

  try {
    const safeTitle = assertAllowedPublishTitle(body.title);
    const safeText = assertPublishTextSize(body.text);
    if (typeof body.currentFullText === 'string' && body.currentFullText.length > 0) {
      assertPublishTextSize(body.currentFullText);
    }
    const finalText = resolveFinalPublishText(body, safeText);
    const { creds, session } = await loginForPublish(env, request, body);
    await editPage(
      creds.domain,
      session,
      safeTitle,
      finalText,
      body.summary || 'Semi-automated edit (https://christran.io/f1)',
      env.WIKI_API_ENDPOINT,
    );
    return corsResponse({ success: true });
  } catch (e: any) {
    return handleGuardedError(e);
  }
}

function mapJolpiVerificationRows(jolpiResults: any[]) {
  return jolpiResults.map((j: any) => ({
    position: j.positionText || j.position,
    driverId: j.driver.driverId,
    driverName: `${j.driver.givenName} ${j.driver.familyName.toUpperCase()}`,
    points: parseFloat(j.points) || 0,
  }));
}

function buildVerificationReport(jolpiResults: any[], statsF1Results: any[] | null) {
  const mappedJolpi = mapJolpiVerificationRows(jolpiResults);
  if (!statsF1Results) {
    return {
      success: false,
      mismatches: [
        'Could not fetch or parse classification data from StatsF1 (round might not have concluded yet).',
      ],
      statsF1Results: [],
      jolpiResults: mappedJolpi,
    };
  }
  const report = verifyResults(jolpiResults, statsF1Results);
  return {
    success: report.success,
    mismatches: report.mismatches,
    statsF1Results,
    jolpiResults: mappedJolpi,
  };
}

async function buildStatPreviewEntry(args: {
  env: any;
  domain: string;
  templateName: string;
  raceName: string;
  winnerCode: string;
  cumulativeStats: Record<string, any>;
}) {
  const pageTitle = `Template:Stats/${args.templateName}`;
  const pageInfo = await getPageContent(
    args.domain,
    pageTitle,
    undefined,
    args.env.WIKI_API_ENDPOINT,
    args.env.PROXY_SECRET,
    args.env.F1_WIKI_STATE,
  ).catch(() => ({ exists: false, content: '' }));
  if (!pageInfo.exists) {
    return {
      template: args.templateName,
      exists: false,
      changed: false,
      updates: [],
      wikitext: '',
    };
  }
  const updated = updateTemplateContent(args.templateName, pageInfo.content, args.cumulativeStats);
  const wikitext = args.raceName
    ? updateCorrectionText(updated.wikitext, 2026, args.raceName, args.winnerCode)
    : updated.wikitext;
  return {
    template: args.templateName,
    exists: true,
    changed: updated.changed,
    updates: updated.updates,
    wikitext,
    currentWikitext: pageInfo.content,
  };
}

function extractRaceWinnerCode(jolpiResults: any[]): string {
  return jolpiResults[0]?.driver?.code || 'VER';
}

function findRoundRaceName(schedule: any[], round: number): string {
  return schedule.find((r) => parseInt(r.round, 10) === round)?.raceName || '';
}

async function fetchStatsPreviewContext(
  env: any,
  apiCtx: F1ApiContext,
  round: number,
  forceRefresh: boolean,
) {
  const [cumulativeStats, jolpiResults, statsF1Results, schedule] = await Promise.all([
    get2026CumulativeStats({ env, upToRound: round, forceRefresh, ctx: apiCtx }),
    getRaceResult(2026, round, false, apiCtx).catch(() => []),
    getStatsF1Results(round).catch(() => null),
    getSchedule(2026, apiCtx).catch(() => []),
  ]);
  return {
    cumulativeStats,
    jolpiResults,
    statsF1Results,
    raceName: findRoundRaceName(schedule, round),
    winnerCode: extractRaceWinnerCode(jolpiResults),
  };
}

async function handleStatsPreview(url: URL, env: any, apiCtx: F1ApiContext): Promise<Response> {
  const roundStr = url.searchParams.get('round');
  if (!roundStr) return corsResponse({ error: 'Round parameter required' }, 400);

  const round = parseInt(roundStr, 10);
  const forceRefresh = url.searchParams.get('refresh') === 'true';
  const domain = env.DEFAULT_WIKI_DOMAIN || 'f1.fandom.com';

  try {
    console.log(
      `Calculating cumulative stats up to round ${round}${forceRefresh ? ' (FORCE REFRESH)' : ''}...`,
    );
    const ctx = await fetchStatsPreviewContext(env, apiCtx, round, forceRefresh);
    const previewResults = await Promise.all(
      STATS_PREVIEW_TEMPLATES.map((templateName) =>
        buildStatPreviewEntry({
          env,
          domain,
          templateName,
          raceName: ctx.raceName,
          winnerCode: ctx.winnerCode,
          cumulativeStats: ctx.cumulativeStats,
        }),
      ),
    );
    return corsResponse({
      round,
      previewResults,
      verification: buildVerificationReport(ctx.jolpiResults, ctx.statsF1Results),
    });
  } catch (e: any) {
    return corsResponse({ error: e.message }, 500);
  }
}

async function publishSingleDashboardStatTemplate(args: {
  env: any;
  creds: { domain: string };
  session: any;
  templateName: string;
  rd: number;
  raceName: string;
  winnerCode: string;
  cumulativeStats: Record<string, any>;
}): Promise<{ template: string; status: string }> {
  const pageTitle = `Template:Stats/${args.templateName}`;
  assertAllowedPublishTitle(pageTitle);
  const pageInfo = await getPageContent(
    args.creds.domain,
    pageTitle,
    undefined,
    args.env.WIKI_API_ENDPOINT,
    args.env.PROXY_SECRET,
    args.env.F1_WIKI_STATE,
  );
  if (!pageInfo.exists) return { template: args.templateName, status: 'Not found' };

  const updated = updateTemplateContent(args.templateName, pageInfo.content, args.cumulativeStats);
  if (!updated.changed) return { template: args.templateName, status: 'No changes' };

  const finalText = args.raceName
    ? updateCorrectionText(updated.wikitext, 2026, args.raceName, args.winnerCode)
    : updated.wikitext;
  assertPublishTextSize(finalText);

  await editPage(
    args.creds.domain,
    args.session,
    pageTitle,
    finalText,
    `Semi-automated edit of stats template up to 2026 Round ${args.rd} (${args.raceName || `Round ${args.rd}`}) (https://christran.io/f1)`,
    args.env.WIKI_API_ENDPOINT,
  );
  return { template: args.templateName, status: 'Updated' };
}

async function fetchRoundStatsMetadata(env: any, apiCtx: F1ApiContext, rd: number) {
  console.log(`Calculating cumulative stats up to round ${rd} for publishing...`);
  const cumulativeStats = await get2026CumulativeStats({
    env,
    upToRound: rd,
    forceRefresh: false,
    ctx: apiCtx,
  });
  const schedule = await getSchedule(2026, apiCtx);
  const raceName = schedule.find((r) => parseInt(r.round, 10) === rd)?.raceName || '';
  const results = await getRaceResult(2026, rd, false, apiCtx).catch(() => []);
  return { cumulativeStats, raceName, winnerCode: results[0]?.driver?.code || 'VER' };
}

async function handlePublishStats(
  request: Request,
  env: any,
  apiCtx: F1ApiContext,
): Promise<Response> {
  const body = (await request.json()) as any;
  const blocked = await requireValidTurnstile(body.turnstileToken, env, request);
  if (blocked) return blocked;
  if (!body.round) return corsResponse({ error: 'Missing required parameters' }, 400);

  try {
    const safeTemplates = assertAllowedStatsTemplateNames(body.templatesToUpdate);
    const { creds, session } = await loginForPublish(env, request, body);
    const rd = parseInt(body.round, 10);
    const meta = await fetchRoundStatsMetadata(env, apiCtx, rd);

    const publishResults = [];
    for (const templateName of safeTemplates) {
      publishResults.push(
        await publishSingleDashboardStatTemplate({
          env,
          creds,
          session,
          templateName,
          rd,
          ...meta,
        }),
      );
    }
    return corsResponse({ success: true, publishResults });
  } catch (e: any) {
    return handleGuardedError(e);
  }
}

export async function dispatchHttpRequest(
  request: Request,
  env: any,
  apiCtx: F1ApiContext,
): Promise<Response> {
  const url = new URL(request.url);
  const routeKey = `${request.method} ${url.pathname}`;

  if (url.pathname === '/' || url.pathname === '/index.html') return handleFrontend(env);

  const handlers: Record<string, () => Promise<Response>> = {
    'GET /api/schedule': () => handleSchedule(url, apiCtx),
    'GET /api/generate-blank-gp': () => handleGenerateBlankGp(url, apiCtx),
    'GET /api/race-data': () => handleRaceData(url, apiCtx),
    'POST /api/scrape-practice': () => handleScrapePractice(request, env, apiCtx),
    'POST /api/wiki-status': () => handleWikiRead(request, env, false),
    'POST /api/wiki-content': () => handleWikiRead(request, env, true),
    'POST /api/wiki-login-test': () => handleWikiLoginTest(request, env),
    'POST /api/publish': () => handlePublish(request, env),
    'GET /api/stats-preview': () => handleStatsPreview(url, env, apiCtx),
    'POST /api/publish-stats': () => handlePublishStats(request, env, apiCtx),
  };

  const handler = handlers[routeKey];
  return handler ? handler() : corsResponse({ error: 'Not found' }, 404);
}
