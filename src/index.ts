import * as Sentry from '@sentry/cloudflare';
import { createSentryOptions } from './sentry';
import { frontendHtml } from './frontend-html';
import { pageContainsHeader, extractBackgroundTemplates } from './wikitext-parse';
import { 
  getSchedule,
  setActiveSeasonSchedule,
  getLatestConcludedRound,
  getRaceResult, 
  getQualifyingResult,
  hasQualifyingSessionTimes,
  getDriverStandings, 
  getConstructorStandings,
  getDriversForRaceWithFallback,
  scrapePracticeSession,
  getPracticeSessionWithFallback,
  parsePracticeHTML,
  mapDriverNames,
  fetchOfficialRaceName,
  getF1RacingKey,
  createF1ApiContextFromEnv,
  fetchRoundJolpicaData,
  invalidateSeasonStandingsCache,
  F1ApiContext,
  ScheduleRace,
  PracticeSessionData,
  fetchFiaEntryListText,
} from './f1-api';
import { isDriverListedInFiaPdf } from './fia-pdf-parser';
import {
  generateGridWikitext, 
  generateQualifyingWikitext, 
  generateSprintQualifyingWikitext,
  generateRaceWikitext, 
  generateStandingsWikitext,
  generatePracticeWikitext,
  generateBlankGPWikitext,
  generateLatestEventsWikitext,
  qualifyingWikitextHasLapTimes,
  shouldSkipDegradedPracticeOverwrite,
  EventInfo,
  formatDesktopDate,
  formatMobileDate,
  generateCareerPositionWikitext,
  generateCareerTeamPositionWikitext,
  getNationalityCode,
  getTeamTemplate,
  detectTestDriversFromJolpica,
  detectTestDriversFromFp1,
  resolveTestDriversForRace,
  isWeakTestDriverList,
  testDriverEntryCompleteness,
  canonicalizeTestDriverWikiName,
  buildRaceDriverKeys,
  isRaceDriver,
  buildTestDriverNameKeys,
  isKnownTestDriver,
  updateEntryListTableIfNeeded,
  addTestDriversToCareerResults,
  extractTestDriversFromCareerResults,
} from './wikitext-generator';
import type { TestDriverEntry } from './wikitext-generator';
import { 
  loginToWiki, 
  getPageContent, 
  editPage,
  editPageWithRetry,
  replaceSectionWikitext,
  getSectionContent,
  isSectionEmptyOrPlaceholder,
  assertAllowedWikiDomain,
  resolveAllowedWikiHosts,
  WikiDomainError,
} from './wiki';
import {
  assertAllowedPracticeSessionUrl,
  UrlAllowlistError,
} from './url-allowlist';
import {
  assertAllowedPublishTitle,
  assertAllowedStatsTemplateNames,
  assertPublishTextSize,
  enforcePublishRateLimit,
  guardErrorResponse,
  resolvePublishCredentials,
} from './publish-guard';
import { 
  generatePromptContext, 
  generateReportForSection,
  appendKvWarning,
} from './llm-reporter';
import { 
  get2026CumulativeStats, 
  updateTemplateContent, 
  updateCorrectionText,
  prepareStatsTemplateUpdate,
} from './stats';
import { getStatsF1Results, verifyResults } from './statsf1';
import {
  isCareerStandingsBehind,
  shouldSyncCareerStandingsForRound,
} from './career-standings-owner';
import {
  parseTeamDriversRegistry,
  TeamDriversRegistry,
} from './team-drivers-registry';
import {
  generateStintAwareWikiResultsText,
  mergeCareerResultsGpTemplate,
  buildCareerPointsRows,
  mergeCareerPointsWikitext,
  gpTemplateNeedsStintAliasUpgrade,
  sprintTemplateNeedsPositionFormatFix,
} from './career-results-stint';
import {
  gpCareerTemplateKey,
  sprintCareerTemplateKey,
  statsTemplateKey,
  gpPageSectionKey,
  latestNewsEventsKey,
  latestDataKey,
  careerStandingsKey,
  careerStandingsRoundKey,
  clearCareerStandingsSynced,
  isCareerStintReprocessComplete,
  markCareerStintReprocessComplete,
  isSprintCareerFormatReprocessComplete,
  markSprintCareerFormatReprocessComplete,
  legacySprintUpdatedKey,
  testDriversCacheKey,
  isKvSynced,
  markKvSynced,
  getGpPageSectionSyncState,
  allRequiredGpPageSectionsSynced,
  allStatsTemplatesSynced,
  isStatsSyncEnabled,
  CareerStandingsPage,
  GpPageSection,
} from './sync-kv';
import {
  beginKvInvocation,
  endKvInvocation,
  acquireCronSyncLock,
  releaseCronSyncLock,
  getDailyKvPutCount,
  getPacificDateString,
  KV_FREE_TIER_DAILY_WRITE_LIMIT,
  trackedKvPut,
  listPendingWikiEditTitles,
  loadPendingWikiEdit,
  clearPendingWikiEdit,
  PendingWikiEdit,
} from './kv-ops';

// CORS response helper
function corsResponse(body: string | object, status = 200, headers: Record<string, string> = {}): Response {
  const defaultHeaders: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };
  
  const responseBody =
    status === 204 || status === 205 || status === 304
      ? null
      : typeof body === 'string'
        ? body
        : JSON.stringify(body);
  
  return new Response(responseBody, {
    status,
    headers: { ...defaultHeaders, ...headers }
  });
}

async function applyPendingWikiEditSyncFlags(kv: any, pending: PendingWikiEdit): Promise<void> {
  if (pending.gpRound != null && pending.gpSections?.length) {
    for (const section of pending.gpSections) {
      await markKvSynced(kv, gpPageSectionKey(pending.gpRound, section as GpPageSection));
    }
  }
  if (pending.syncKeys?.length) {
    for (const key of pending.syncKeys) {
      await markKvSynced(kv, key);
    }
  }
}

/**
 * Replay wiki edits that previously failed twice. Uses the saved wikitext so we
 * do not re-fetch Jolpica/OpenF1 or re-run the LLM.
 */
async function flushPendingWikiEdits(
  env: any,
  domain: string,
  apiEndpoint: string | undefined,
  getSession: () => Promise<any>
): Promise<void> {
  const kv = env.F1_WIKI_STATE;
  if (!kv) return;

  const titles = await listPendingWikiEditTitles(kv);
  if (titles.length === 0) return;

  console.log(`Replaying ${titles.length} pending wiki edit(s) from KV...`);
  const session = await getSession();

  for (const title of titles) {
    const pending = await loadPendingWikiEdit(kv, title);
    if (!pending) {
      await clearPendingWikiEdit(kv, title);
      continue;
    }

    console.log(`  Replaying pending edit for "${title}" (saved ${pending.savedAt})...`);
    try {
      const result = await editPageWithRetry(
        pending.domain || domain,
        session,
        pending.title,
        pending.text,
        pending.summary,
        pending.apiEndpoint || apiEndpoint,
        {
          persistOnFailure: true,
          meta: {
            gpRound: pending.gpRound,
            gpSections: pending.gpSections,
            syncKeys: pending.syncKeys,
          },
        }
      );

      if (result === 'published') {
        await applyPendingWikiEditSyncFlags(kv, pending);
        await clearPendingWikiEdit(kv, title);
        console.log(`  Successfully published pending edit for "${title}"`);
      } else {
        console.log(`  Pending edit for "${title}" deferred again after retry`);
      }
    } catch (e: any) {
      console.error(`  Failed to replay pending edit for "${title}": ${e.message}`);
    }
  }
}

async function verifyTurnstile(token: string, secretKey: string | undefined, request: Request): Promise<boolean> {
  const url = new URL(request.url);
  // Bypass Turnstile on localhost or 127.0.0.1
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]') {
    console.log("Bypassing Turnstile verification on localhost.");
    return true;
  }

  // Bypass Turnstile if secretKey is not configured (since they use real sitekey in wrangler.toml, test secretkey will always fail)
  if (!secretKey) {
    console.warn("TURNSTILE_SECRET_KEY is not set. Bypassing Turnstile verification.");
    return true;
  }

  if (!token) return false;

  try {
    const verifyBody = new FormData();
    verifyBody.append("secret", secretKey);
    verifyBody.append("response", token);
    verifyBody.append("remoteip", request.headers.get("CF-Connecting-IP") || "");

    const verifyResponse = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: verifyBody,
    });
    const verifyResult = await verifyResponse.json() as { success: boolean };
    return verifyResult.success;
  } catch (e) {
    console.error("Turnstile verification error:", e);
    return false;
  }
}

// Router and Handler
export default Sentry.withSentry(
  createSentryOptions,
  {
    async fetch(request: Request, _env: any, _ctx: any): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;

    // Handle OPTIONS requests (preflight)
    if (method === 'OPTIONS') {
      return corsResponse('', 204);
    }

    beginKvInvocation();
    try {
      const apiCtx = createF1ApiContextFromEnv(_env);

      // 1. Serve SPA Frontend
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const siteKey = _env.TURNSTILE_SITE_KEY || "0x4AAAAAABoDGtBnq2BXlSqW";
        const injectedHtml = frontendHtml.replace('__TURNSTILE_SITE_KEY__', siteKey);
        return new Response(injectedHtml, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
      }

      // 2. Fetch Season Schedule
      if (url.pathname === '/api/schedule' && method === 'GET') {
        const yearStr = url.searchParams.get('year');
        if (!yearStr) return corsResponse({ error: 'Year parameter required' }, 400);
        
        const year = parseInt(yearStr, 10);
        const schedule = await getSchedule(year, apiCtx);
        return corsResponse({ schedule });
      }

      // 2.5 Generate Blank GP Page Wikitext
      if (url.pathname === '/api/generate-blank-gp' && method === 'GET') {
        const yearStr = url.searchParams.get('year');
        const roundStr = url.searchParams.get('round');
        
        if (!yearStr || !roundStr) {
          return corsResponse({ error: 'Year and round parameters required' }, 400);
        }
        
        const year = parseInt(yearStr, 10);
        const round = parseInt(roundStr, 10);
        
        const schedule = await getSchedule(year, apiCtx);
        const race = schedule.find(r => parseInt(r.round, 10) === round);
        if (!race) {
          return corsResponse({ error: `Round ${round} not found in schedule` }, 404);
        }
        
        const drivers = await getDriversForRaceWithFallback(year, round, apiCtx);
        
        const racingKey = getF1RacingKey(race.raceName);
        const officialName = await fetchOfficialRaceName(year, racingKey).catch(() => null);
        const wikitext = generateBlankGPWikitext(race, drivers, officialName);
        
        return corsResponse({ wikitext });
      }

      // 3. Fetch Race Data and Generate Wikitexts
      if (url.pathname === '/api/race-data' && method === 'GET') {
        const yearStr = url.searchParams.get('year');
        const roundStr = url.searchParams.get('round');
        
        if (!yearStr || !roundStr) {
          return corsResponse({ error: 'Year and round parameters required' }, 400);
        }
        
        const year = parseInt(yearStr, 10);
        const round = parseInt(roundStr, 10);

        // Fetch everything concurrently
        const [
          drivers,
          raceResults,
          qualiResults,
          currentDrivers,
          prevDrivers,
          currentConstructors,
          prevConstructors,
        ] = await Promise.all([
          getDriversForRaceWithFallback(year, round, apiCtx),
          getRaceResult(year, round, false, apiCtx).catch(() => []),
          getQualifyingResult(year, round, apiCtx).catch(() => []),
          getDriverStandings(year, round, apiCtx).catch(() => []),
          round > 1 ? getDriverStandings(year, round - 1, apiCtx).catch(() => null) : Promise.resolve(null),
          getConstructorStandings(year, round, apiCtx).catch(() => []),
          round > 1 ? getConstructorStandings(year, round - 1, apiCtx).catch(() => null) : Promise.resolve(null),
        ]);

        // Sprint is optional, query it separately
        let sprintResults: any[] = [];
        try {
          sprintResults = await getRaceResult(year, round, true, apiCtx);
        } catch (e) {
          // No sprint race
        }

        // Generate wikitexts
        const gridWikitext = generateGridWikitext(qualiResults);
        const qualifyingWikitext = generateQualifyingWikitext(qualiResults);
        const raceWikitext = generateRaceWikitext(raceResults, false);
        const sprintWikitext = sprintResults.length > 0 ? generateRaceWikitext(sprintResults, true) : 'No sprint data available for this round.';
        const standingsWikitext = generateStandingsWikitext(
          currentDrivers,
          prevDrivers,
          currentConstructors,
          prevConstructors
        );

        return corsResponse({
          drivers,
          wikitexts: {
            grid: gridWikitext,
            qualifying: qualifyingWikitext,
            race: raceWikitext,
            sprint: sprintWikitext,
            standings: standingsWikitext
          }
        });
      }

      // 4. Scrape or Parse Practice HTML
      if (url.pathname === '/api/scrape-practice' && method === 'POST') {
        const body = await request.json() as any;
        const { year, round, url: fp1Url, pastedHtml, fallbackOnly, turnstileToken } = body;

        // Bypass Turnstile validation for fallback-only requests to prevent consumption race conditions
        if (!fallbackOnly) {
          const isTokenValid = await verifyTurnstile(turnstileToken, _env.TURNSTILE_SECRET_KEY, request);
          if (!isTokenValid) {
            return corsResponse({ error: 'CAPTCHA verification failed. Please try again.' }, 403);
          }
        }

        if (!year || !round) {
          return corsResponse({ error: 'Year and round parameters required' }, 400);
        }

        const yr = parseInt(year, 10);
        const rd = parseInt(round, 10);

        const drivers = await getDriversForRaceWithFallback(yr, rd, apiCtx);
        const qualiResults = await getQualifyingResult(yr, rd, apiCtx).catch(() => null);

        // Fallback Only: empty table
        if (fallbackOnly) {
          const wikitext = generatePracticeWikitext(drivers, qualiResults, null, null, null);
          return corsResponse({ wikitext });
        }

        // Pasted HTML: manual fallback parsing
        if (pastedHtml) {
          const parsed = parsePracticeHTML(pastedHtml);
          const mapped = mapDriverNames(parsed, drivers);
          // Set as FP1, leave others DNP
          const wikitext = generatePracticeWikitext(drivers, qualiResults, mapped, null, null);
          return corsResponse({ wikitext, fp1: mapped });
        }

        // Auto fetch: OpenF1 primary, F1.com URL scrape fallback
        const schedule = await getSchedule(yr, apiCtx).catch(() => []);
        const race = schedule.find(r => parseInt(r.round, 10) === rd);
        const raceName = race?.raceName || 'Grand Prix';

        let fp1: Record<string, PracticeSessionData> | null = null;
        let fp2: Record<string, PracticeSessionData> | null = null;
        let fp3: Record<string, PracticeSessionData> | null = null;

        if (race) {
          const [fp1Fetch, fp2Fetch, fp3Fetch] = await Promise.all([
            getPracticeSessionWithFallback(yr, rd, raceName, race, 1, drivers, apiCtx).catch(() => null),
            getPracticeSessionWithFallback(yr, rd, raceName, race, 2, drivers, apiCtx).catch(() => null),
            getPracticeSessionWithFallback(yr, rd, raceName, race, 3, drivers, apiCtx).catch(() => null),
          ]);
          fp1 = fp1Fetch?.data ?? null;
          fp2 = fp2Fetch?.data ?? null;
          fp3 = fp3Fetch?.data ?? null;
        } else if (fp1Url) {
          let safeFp1Url: string;
          try {
            safeFp1Url = assertAllowedPracticeSessionUrl(fp1Url);
          } catch (e: any) {
            if (e instanceof UrlAllowlistError || e?.name === 'UrlAllowlistError') {
              return corsResponse({ error: e.message }, 400);
            }
            throw e;
          }
          const fp2Url = safeFp1Url.replace('/practice/1', '/practice/2');
          const fp3Url = safeFp1Url.replace('/practice/1', '/practice/3');
          const [fp1Fetch, fp2Fetch, fp3Fetch] = await Promise.all([
            scrapePracticeSession(safeFp1Url, drivers).catch(() => null),
            scrapePracticeSession(fp2Url, drivers).catch(() => null),
            scrapePracticeSession(fp3Url, drivers).catch(() => null),
          ]);
          fp1 = fp1Fetch?.data ?? null;
          fp2 = fp2Fetch?.data ?? null;
          fp3 = fp3Fetch?.data ?? null;
        } else {
          return corsResponse({ error: 'Practice URL required when race schedule is unavailable' }, 400);
        }

        const wikitext = generatePracticeWikitext(drivers, qualiResults, fp1, fp2, fp3);

        return corsResponse({ wikitext, fp1, fp2, fp3 });
      }

      // 5. Check Wiki Page Status
      if (url.pathname === '/api/wiki-status' && method === 'POST') {
        const body = await request.json() as any;
        const { domain, title } = body;
        if (!domain || !title) return corsResponse({ error: 'Domain and title required' }, 400);

        // No Turnstile here: matches other unauthenticated read APIs (/api/schedule, etc.)
        // and the dashboard calls these without a CAPTCHA token. SSRF is closed via allowlist.
        let safeDomain: string;
        try {
          safeDomain = assertAllowedWikiDomain(domain, resolveAllowedWikiHosts(_env));
        } catch (e: any) {
          if (e instanceof WikiDomainError || e?.name === 'WikiDomainError') {
            return corsResponse({ error: e.message }, 400);
          }
          throw e;
        }

        const pageInfo = await getPageContent(safeDomain, title, undefined, _env.WIKI_API_ENDPOINT, _env.PROXY_SECRET, _env.F1_WIKI_STATE);
        return corsResponse({ exists: pageInfo.exists });
      }

      // 6. Fetch Page Content
      if (url.pathname === '/api/wiki-content' && method === 'POST') {
        const body = await request.json() as any;
        const { domain, title } = body;
        if (!domain || !title) return corsResponse({ error: 'Domain and title required' }, 400);

        // No Turnstile here: same rationale as /api/wiki-status (read path + dashboard UX).
        let safeDomain: string;
        try {
          safeDomain = assertAllowedWikiDomain(domain, resolveAllowedWikiHosts(_env));
        } catch (e: any) {
          if (e instanceof WikiDomainError || e?.name === 'WikiDomainError') {
            return corsResponse({ error: e.message }, 400);
          }
          throw e;
        }

        const pageInfo = await getPageContent(safeDomain, title, undefined, _env.WIKI_API_ENDPOINT, _env.PROXY_SECRET, _env.F1_WIKI_STATE);
        return corsResponse({ exists: pageInfo.exists, content: pageInfo.content });
      }

      // 7. Test Login Connection
      if (url.pathname === '/api/wiki-login-test' && method === 'POST') {
        const body = await request.json() as any;
        const { domain, username, password, turnstileToken } = body;

        const isTokenValid = await verifyTurnstile(turnstileToken, _env.TURNSTILE_SECRET_KEY, request);
        if (!isTokenValid) {
          return corsResponse({ error: 'CAPTCHA verification failed. Please try again.' }, 403);
        }

        if (!domain || !username || !password) {
          return corsResponse({ error: 'Domain, username, and password required' }, 400);
        }

        try {
          await loginToWiki({ 
            domain, username, botPassword: password,
            apiEndpoint: _env.WIKI_API_ENDPOINT,
            proxySecret: _env.PROXY_SECRET,
            kvState: _env.F1_WIKI_STATE
          });
          return corsResponse({ success: true });
        } catch (e: any) {
          return corsResponse({ success: false, error: e.message }, 401);
        }
      }

      // 8. Publish or edit page
      if (url.pathname === '/api/publish' && method === 'POST') {
        const body = await request.json() as any;
        const { 
          domain, username, password, 
          title, text, summary, 
          sectionHeader, currentFullText,
          turnstileToken,
          ownerToken,
        } = body;

        const isTokenValid = await verifyTurnstile(turnstileToken, _env.TURNSTILE_SECRET_KEY, request);
        if (!isTokenValid) {
          return corsResponse({ error: 'CAPTCHA verification failed. Please try again.' }, 403);
        }

        try {
          await enforcePublishRateLimit(_env.F1_WIKI_STATE, request);
          const creds = resolvePublishCredentials(_env, {
            domain, username, password, ownerToken,
          });
          const safeTitle = assertAllowedPublishTitle(title);
          const safeText = assertPublishTextSize(text);
          if (typeof currentFullText === 'string' && currentFullText.length > 0) {
            assertPublishTextSize(currentFullText);
          }

          const session = await loginToWiki({ 
            domain: creds.domain,
            username: creds.username,
            botPassword: creds.password,
            apiEndpoint: _env.WIKI_API_ENDPOINT,
            proxySecret: _env.PROXY_SECRET,
            kvState: _env.F1_WIKI_STATE
          });
          
          let finalText = safeText;
          if (sectionHeader) {
            // Edit section logic
            const baseText = typeof currentFullText === 'string' ? currentFullText : '';
            finalText = replaceSectionWikitext(baseText, sectionHeader, safeText);
            assertPublishTextSize(finalText);
          }

          await editPage(creds.domain, session, safeTitle, finalText, summary || 'Semi-automated edit (https://christran.io/f1)', _env.WIKI_API_ENDPOINT);
          return corsResponse({ success: true });
        } catch (e: any) {
          const guarded = guardErrorResponse(e);
          if (guarded) return corsResponse({ success: false, error: guarded.error }, guarded.status);
          return corsResponse({ success: false, error: e.message }, 500);
        }
      }

      // 8.5 Preview Stats Updates
      if (url.pathname === '/api/stats-preview' && method === 'GET') {
        const roundStr = url.searchParams.get('round');
        if (!roundStr) return corsResponse({ error: 'Round parameter required' }, 400);
        
        const round = parseInt(roundStr, 10);
        const forceRefresh = url.searchParams.get('refresh') === 'true';
        const domain = _env.DEFAULT_WIKI_DOMAIN || "f1.fandom.com";
        
        try {
          console.log(`Calculating cumulative stats up to round ${round}${forceRefresh ? ' (FORCE REFRESH)' : ''}...`);
          
          // Run Jolpi API fetch, StatsF1 classification fetch, schedule fetch, and cumulative stats calculation concurrently
          const [cumulativeStats, jolpiResults, statsF1Results, schedule] = await Promise.all([
            get2026CumulativeStats(_env, round, forceRefresh, apiCtx),
            getRaceResult(2026, round, false, apiCtx).catch(() => []),
            getStatsF1Results(round).catch(() => null),
            getSchedule(2026, apiCtx).catch(() => [])
          ]);
          
          const race = schedule.find((r: any) => parseInt(r.round, 10) === round);
          const raceName = race ? race.raceName : '';
          
          let winnerCode = 'VER';
          if (jolpiResults.length > 0 && jolpiResults[0].driver?.code) {
            winnerCode = jolpiResults[0].driver.code;
          }
          
          let verificationReport = null;
          if (statsF1Results) {
            const report = verifyResults(jolpiResults, statsF1Results);
            verificationReport = {
              success: report.success,
              mismatches: report.mismatches,
              statsF1Results,
              jolpiResults: jolpiResults.map((j: any) => ({
                position: j.positionText || j.position,
                driverId: j.driver.driverId,
                driverName: j.driver.givenName + " " + j.driver.familyName.toUpperCase(),
                points: parseFloat(j.points) || 0
              }))
            };
          } else {
            verificationReport = {
              success: false,
              mismatches: ["Could not fetch or parse classification data from StatsF1 (round might not have concluded yet)."],
              statsF1Results: [],
              jolpiResults: jolpiResults.map((j: any) => ({
                position: j.positionText || j.position,
                driverId: j.driver.driverId,
                driverName: j.driver.givenName + " " + j.driver.familyName.toUpperCase(),
                points: parseFloat(j.points) || 0
              }))
            };
          }
          
          const templates = [
            "Championships", "Distance", "DistanceLed", "Doubles", "Entries",
            "FastestLaps", "FrontRows", "Grand Chelems", "HatTricks", "Laps",
            "LapsLed", "Podiums", "Points", "Poles", "RacesLed",
            "SprintFastestLaps", "SprintPodiums", "SprintPoles", "SprintWins", "Starts", "Wins"
          ];
          
          const previewResults = await Promise.all(templates.map(async (temp) => {
            const pageTitle = `Template:Stats/${temp}`;
            const pageInfo = await getPageContent(domain, pageTitle, undefined, _env.WIKI_API_ENDPOINT, _env.PROXY_SECRET, _env.F1_WIKI_STATE).catch(() => ({ exists: false, content: '' }));
            
            if (!pageInfo.exists) {
              return { template: temp, exists: false, changed: false, updates: [], wikitext: '' };
            }
            
            const updated = updateTemplateContent(temp, pageInfo.content, cumulativeStats);
            let wikitext = updated.wikitext;
            if (raceName) {
              wikitext = updateCorrectionText(wikitext, 2026, raceName, winnerCode);
            }
            
            return {
              template: temp,
              exists: true,
              changed: updated.changed,
              updates: updated.updates,
              wikitext: wikitext,
              currentWikitext: pageInfo.content
            };
          }));
          
          return corsResponse({ round, previewResults, verification: verificationReport });
        } catch (e: any) {
          return corsResponse({ error: e.message }, 500);
        }
      }

      // 8.6 Deploy Stats Templates
      if (url.pathname === '/api/publish-stats' && method === 'POST') {
        const body = await request.json() as any;
        const { 
          domain, username, password, 
          round, templatesToUpdate,
          turnstileToken,
          ownerToken,
        } = body;

        const isTokenValid = await verifyTurnstile(turnstileToken, _env.TURNSTILE_SECRET_KEY, request);
        if (!isTokenValid) {
          return corsResponse({ error: 'CAPTCHA verification failed. Please try again.' }, 403);
        }

        if (!round) {
          return corsResponse({ error: 'Missing required parameters' }, 400);
        }

        try {
          await enforcePublishRateLimit(_env.F1_WIKI_STATE, request);
          const creds = resolvePublishCredentials(_env, {
            domain, username, password, ownerToken,
          });
          const safeTemplates = assertAllowedStatsTemplateNames(templatesToUpdate);

          const session = await loginToWiki({ 
            domain: creds.domain,
            username: creds.username,
            botPassword: creds.password,
            apiEndpoint: _env.WIKI_API_ENDPOINT,
            proxySecret: _env.PROXY_SECRET,
            kvState: _env.F1_WIKI_STATE
          });

          const rd = parseInt(round, 10);
          console.log(`Calculating cumulative stats up to round ${rd} for publishing...`);
          const cumulativeStats = await get2026CumulativeStats(_env, rd, false, apiCtx);

          // Get latest race info for correction text update
          const schedule = await getSchedule(2026, apiCtx);
          const race = schedule.find(r => parseInt(r.round, 10) === rd);
          const raceName = race ? race.raceName : '';
          
          let winnerCode = 'VER';
          try {
            const results = await getRaceResult(2026, rd, false, apiCtx);
            if (results.length > 0 && results[0].driver?.code) {
              winnerCode = results[0].driver.code;
            }
          } catch (e) {
            // ignore
          }

          const publishResults: any[] = [];

          for (const temp of safeTemplates) {
            const pageTitle = `Template:Stats/${temp}`;
            assertAllowedPublishTitle(pageTitle);
            const pageInfo = await getPageContent(creds.domain, pageTitle, undefined, _env.WIKI_API_ENDPOINT, _env.PROXY_SECRET, _env.F1_WIKI_STATE);
            
            if (!pageInfo.exists) {
              publishResults.push({ template: temp, status: 'Not found' });
              continue;
            }

            const updated = updateTemplateContent(temp, pageInfo.content, cumulativeStats);
            if (updated.changed) {
              let finalText = updated.wikitext;
              if (raceName) {
                finalText = updateCorrectionText(finalText, 2026, raceName, winnerCode);
              }
              assertPublishTextSize(finalText);
              
              await editPage(creds.domain, session, pageTitle, finalText, `Semi-automated edit of stats template up to 2026 Round ${rd} (${raceName || `Round ${rd}`}) (https://christran.io/f1)`, _env.WIKI_API_ENDPOINT);
              publishResults.push({ template: temp, status: 'Updated' });
            } else {
              publishResults.push({ template: temp, status: 'No changes' });
            }
          }

          return corsResponse({ success: true, publishResults });
        } catch (e: any) {
          const guarded = guardErrorResponse(e);
          if (guarded) return corsResponse({ success: false, error: guarded.error }, guarded.status);
          return corsResponse({ success: false, error: e.message }, 500);
        }
      }

      // 404 handler
      return corsResponse({ error: 'Not found' }, 404);

    } catch (e: any) {
      return corsResponse({ error: e.message }, 500);
    } finally {
      await endKvInvocation(_env.F1_WIKI_STATE);
    }
  },

  async scheduled(event: any, env: any, _ctx: any): Promise<void> {
    beginKvInvocation();
    const lockOwner = crypto.randomUUID();
    let lockHeld = false;
    try {
      const cronTrigger = event?.cron || "";
      console.log(`Scheduled sync trigger fired! Trigger: ${cronTrigger || "manual/unknown"}`);

      const username = env.WIKI_BOT_USERNAME;
      const password = env.WIKI_BOT_PASSWORD;
      const domain = env.DEFAULT_WIKI_DOMAIN || "f1.fandom.com";
      const apiEndpoint = env.WIKI_API_ENDPOINT;
      const proxySecret = env.PROXY_SECRET;

      if (!username || !password) {
        console.error("Sync cancelled: Bot credentials (WIKI_BOT_USERNAME or WIKI_BOT_PASSWORD) not found in secrets.");
        return;
      }

      const isHighFrequency = cronTrigger === "*/21 * * * *";
      const now = new Date();

      if (isHighFrequency && now.getUTCMinutes() === 0) {
        console.log("High-frequency sync skipped: hourly cron runs at the top of each hour.");
        return;
      }

      lockHeld = await acquireCronSyncLock(env.F1_WIKI_STATE, lockOwner);
      if (!lockHeld) {
        return;
      }

      const apiCtx = createF1ApiContextFromEnv(env);
      const year = 2026;
      const schedule = await getSchedule(year, apiCtx);
      console.log(`Loaded schedule with ${schedule.length} rounds.`);

      // Career template one-time migrations must stay lightweight (career templates only).
      const stintReprocessPending = env.F1_WIKI_STATE
        ? !(await isCareerStintReprocessComplete(env.F1_WIKI_STATE))
        : false;
      const sprintFormatReprocessPending = env.F1_WIKI_STATE
        ? !(await isSprintCareerFormatReprocessComplete(env.F1_WIKI_STATE))
        : false;
      const careerReprocessOnly = stintReprocessPending || sprintFormatReprocessPending;
      if (stintReprocessPending) {
        console.log(
          'Career GP stint-alias reprocess pending — will process all concluded 2026 rounds this run.'
        );
      }
      if (sprintFormatReprocessPending) {
        console.log(
          'Sprint career position-format reprocess pending — will process all concluded sprint weekends this run.'
        );
      }
      if (careerReprocessOnly) {
        console.log(
          'Career template reprocess mode — skipping GP page sections, news/Latest_Data, stats, and pending GP edits.'
        );
      }
      
      // Determine if a race weekend is currently active
      let activeWeekendRace: any = null;
      for (const race of schedule) {
        const { startTime, endTime } = getRaceTimes(race);
        if (now >= startTime && now <= endTime) {
          activeWeekendRace = race;
          break;
        }
      }

      const statsSyncEnabled = isStatsSyncEnabled(env);
      if (!statsSyncEnabled) {
        console.log("STATS_SYNC is not set to TRUE — skipping all Stats template cron tasks.");
      }
      
      if (isHighFrequency && !activeWeekendRace) {
        console.log("High-frequency sync skipped: No F1 race weekend is currently active.");
        return;
      }

      // Check and send the daily proxy call summary email at 6 AM Pacific Time (only on hourly/low-frequency/manual sync)
      if (!isHighFrequency && env.F1_WIKI_STATE && env.RESEND_API_KEY) {
        try {
          await checkAndSendDailySummary(env);
        } catch (e: any) {
          console.error("Daily summary email check failed:", e.message);
        }
      }

      // Lazy Fandom login helper to save proxy hits/emails (only login if we actually perform edits)
      let session: any = null;
      const getSession = async () => {
        if (!session) {
          console.log("Logging into Fandom via proxy...");
          session = await loginToWiki({
            domain,
            username,
            botPassword: password,
            apiEndpoint,
            proxySecret,
            kvState: env.F1_WIKI_STATE
          });
        }
        return session;
      };

      // Replay any wiki edits that failed previously before regenerating content.
      if (!careerReprocessOnly) {
        try {
          await flushPendingWikiEdits(env, domain, apiEndpoint, getSession);
        } catch (e: any) {
          console.error("Failed to flush pending wiki edits:", e.message);
        }
      }

      // --- Sync Latest F1 News/Events (only on hourly/low-frequency/manual sync) ---
      if (!isHighFrequency && !careerReprocessOnly) {
        try {
          await syncLatestNewsEvents(env, getSession, schedule, apiCtx);
        } catch (e: any) {
          console.error("Failed to sync latest news/events template:", e.message);
        }
        setActiveSeasonSchedule(apiCtx, schedule);
      }

      // --- Sync Template:Latest_Data after the latest GP results are published ---
      // Runs on hourly cron always, and on high-frequency during an active race weekend
      // so the template updates soon after the race concludes.
      if ((!isHighFrequency || activeWeekendRace) && !careerReprocessOnly) {
        try {
          await syncLatestDataTemplate(env, getSession, schedule, apiCtx);
        } catch (e: any) {
          console.error("Failed to sync Latest_Data template:", e.message);
        }
        setActiveSeasonSchedule(apiCtx, schedule);
      }

      // Filter to races that have concluded
      const concludedRaces = schedule.filter(race => {
        const gpTime = new Date(`${race.date}T${race.time || "12:00:00Z"}`);
        return now > gpTime;
      });

      // Sort concluded races by round descending (latest first)
      concludedRaces.sort((a, b) => parseInt(b.round, 10) - parseInt(a.round, 10));

      // Limit completed checking to only the last 2 completed rounds (unless stint migration pending)
      const completedRacesToProcess =
        careerReprocessOnly
          ? concludedRaces
          : concludedRaces.slice(0, 2);

      // Find the next upcoming/current race (ongoing race weekend)
      const nextRace = schedule.find(race => {
        const gpTime = new Date(`${race.date}T${race.time || "12:00:00Z"}`);
        return now <= gpTime;
      });

      // Combine completed and upcoming/ongoing race for processing, avoiding duplicates
      const racesToProcessMap = new Map<number, any>();
      completedRacesToProcess.forEach(r => racesToProcessMap.set(parseInt(r.round, 10), r));
      if (nextRace && !careerReprocessOnly) {
        racesToProcessMap.set(parseInt(nextRace.round, 10), nextRace);
      }
      const racesToProcess = Array.from(racesToProcessMap.values());
      // Sort them by round so they are processed in order
      racesToProcess.sort((a, b) => parseInt(a.round, 10) - parseInt(b.round, 10));

      const seasonYear = 2026;
      let teamDriversRegistry: TeamDriversRegistry | null = null;
      try {
        const wikiDomain = env.DEFAULT_WIKI_DOMAIN || 'f1.fandom.com';
        const teamDriversTitle = `Template:Team Drivers/${seasonYear}`;
        const teamPage = await getPageContent(
          wikiDomain,
          teamDriversTitle,
          undefined,
          apiEndpoint,
          proxySecret,
          env.F1_WIKI_STATE
        );
        if (teamPage.exists && teamPage.content) {
          teamDriversRegistry = parseTeamDriversRegistry(seasonYear, teamPage.content);
          console.log(
            `Loaded Team Drivers/${seasonYear} registry (${teamDriversRegistry.stints.length} driver slots).`
          );
        } else {
          console.warn(
            `Team Drivers/${seasonYear} registry unavailable — stint pipe aliases will not be generated this run.`
          );
        }
      } catch (e: any) {
        console.warn(`Could not load Team Drivers registry: ${e.message}`);
      }

      for (const race of racesToProcess) {
        const round = parseInt(race.round, 10);
        const raceName = race.raceName;

        // Calculate session end times
        const qualiStartTime = race.Qualifying ? new Date(`${race.Qualifying.date}T${race.Qualifying.time || "00:00:00Z"}`) : null;
        let qualiEndTime: Date | null = null;
        if (qualiStartTime) {
          qualiEndTime = new Date(qualiStartTime.getTime() + 60 * 60 * 1000);
        } else {
          qualiEndTime = new Date(`${race.date}T00:00:00Z`);
          qualiEndTime.setUTCDate(qualiEndTime.getUTCDate() - 1);
          qualiEndTime = new Date(qualiEndTime.getTime() + 18 * 60 * 60 * 1000);
        }
        const isQualiConcluded = now >= qualiEndTime;

        let sprintQualiEndTime: Date | null = null;
        if (race.SprintQualifying) {
          const sprintQualiStartTime = new Date(`${race.SprintQualifying.date}T${race.SprintQualifying.time || "00:00:00Z"}`);
          sprintQualiEndTime = new Date(sprintQualiStartTime.getTime() + 60 * 60 * 1000);
        } else if (race.Sprint) {
          sprintQualiEndTime = new Date(`${race.date}T00:00:00Z`);
          sprintQualiEndTime.setUTCDate(sprintQualiEndTime.getUTCDate() - 2);
          sprintQualiEndTime = new Date(sprintQualiEndTime.getTime() + 18 * 60 * 60 * 1000);
        }
        const isSprintQualiConcluded = sprintQualiEndTime ? now >= sprintQualiEndTime : false;

        const fp1EndTime = getPracticeEndTime(race.FirstPractice);
        const fp2EndTime = getPracticeEndTime(race.SecondPractice);
        const fp3EndTime = getPracticeEndTime(race.ThirdPractice);
        const isFp1Concluded = fp1EndTime ? now >= fp1EndTime : false;
        const isFp2Concluded = fp2EndTime ? now >= fp2EndTime : false;
        const isFp3Concluded = fp3EndTime ? now >= fp3EndTime : false;

        const fp1StartTime = race.FirstPractice ? new Date(`${getRaceStartDate(race)}T${race.FirstPractice.time || "00:00:00Z"}`) : null;
        const isBackgroundTime = fp1StartTime ? now >= new Date(fp1StartTime.getTime() - 60 * 60 * 1000) : false;

        let sprintEndTime: Date | null = null;
        let isSprintConcluded = false;
        if (race.Sprint) {
          const sprintStartTime = new Date(`${race.Sprint.date}T${race.Sprint.time || "00:00:00Z"}`);
          sprintEndTime = new Date(sprintStartTime.getTime() + 45 * 60 * 1000);
          isSprintConcluded = now >= sprintEndTime;
        }

        const raceStartTime = new Date(`${race.date}T${race.time || "12:00:00Z"}`);
        const raceEndTime = new Date(raceStartTime.getTime() + 2 * 60 * 60 * 1000);
        const isRaceConcluded = now >= raceEndTime;
        const gpSessionCompleted = now >= raceEndTime;

        const gpCareerKey = gpCareerTemplateKey(round);
        const sprintCareerKey = sprintCareerTemplateKey(round);
        const isFinalRound = round === schedule.length;
        const pageTiming = {
          hasSprint: !!race.Sprint,
          isQualiConcluded,
          isSprintQualiConcluded,
          isSprintConcluded,
          isRaceConcluded,
          isFp1Concluded,
          isFp2Concluded,
          isFp3Concluded,
          isBackgroundTime,
        };

        const [
          gpCareerTemplateSynced,
          sprintCareerTemplateSynced,
          statsTemplatesSynced,
          gpPageSectionState,
        ] = env.F1_WIKI_STATE
          ? await Promise.all([
              isKvSynced(env.F1_WIKI_STATE, gpCareerKey),
              isKvSynced(env.F1_WIKI_STATE, sprintCareerKey, [legacySprintUpdatedKey(round)]),
              statsSyncEnabled
                ? allStatsTemplatesSynced(env.F1_WIKI_STATE, round, {
                    isSprintWeekend: !!race.Sprint,
                    isFinalRound,
                  })
                : Promise.resolve(true),
              getGpPageSectionSyncState(env.F1_WIKI_STATE, round),
            ])
          : [false, false, !statsSyncEnabled, {} as Record<GpPageSection, boolean>];

        const gpPageFullySynced = allRequiredGpPageSectionsSynced(gpPageSectionState, pageTiming);

        const sprintFullyHandled =
          !race.Sprint ||
          ((sprintCareerTemplateSynced && !sprintFormatReprocessPending) || !isSprintConcluded);
        // Longer window for the latest concluded round: practice may have {{Unknown-CON}} from
        // OpenF1 constructor gaps, and standings may have been frozen before Jolpica published points.
        const contentRepairUntil = new Date(raceEndTime.getTime() + 7 * 24 * 60 * 60 * 1000);
        const latestConcluded = apiCtx.latestConcludedRound ?? 0;
        const allowContentRepair =
          now < contentRepairUntil && isRaceConcluded && round === latestConcluded;
        const standingsSourceRound = env.F1_WIKI_STATE
          ? await env.F1_WIKI_STATE.get(careerStandingsRoundKey())
          : null;
        // Only the latest concluded round owns Career Points/Position/Team_Position. Older
        // rounds in the last-2 processing loop must not rewrite them (hourly flip-flops).
        const careerStandingsBehind = isCareerStandingsBehind({
          isRaceConcluded,
          round,
          latestConcludedRound: latestConcluded,
          standingsSourceRound,
        });
        const roundFullySynced =
          (!gpSessionCompleted || (gpCareerTemplateSynced && !stintReprocessPending)) &&
          sprintFullyHandled &&
          (!isRaceConcluded || statsTemplatesSynced) &&
          gpPageFullySynced &&
          !careerStandingsBehind;

        // Order-only qualifying can be marked synced with blank Q times. Keep processing the
        // weekend for a grace period so we can re-sync once Jolpica/OpenF1 publish times.
        const weekendRepairUntil = new Date(raceEndTime.getTime() + 48 * 60 * 60 * 1000);
        const allowQualiTimesRepair = now < weekendRepairUntil;

        if (roundFullySynced && !allowQualiTimesRepair && !allowContentRepair) {
          console.log(`Round ${round} (${raceName}) fully synced in KV. Skipping all Jolpica fetches.`);
          continue;
        }

        if (careerStandingsBehind) {
          console.log(
            `Round ${round} (${raceName}): Career standings templates still on round ${standingsSourceRound ?? 'unknown'}; will sync with race results.`
          );
        }

        const needGpCareerTemplate =
          gpSessionCompleted && (!gpCareerTemplateSynced || stintReprocessPending);
        const needSprintTemplate =
          !!race.Sprint && isSprintConcluded && (!sprintCareerTemplateSynced || sprintFormatReprocessPending);
        const needStats =
          !careerReprocessOnly && statsSyncEnabled && isRaceConcluded && !statsTemplatesSynced;
        const needGpPage = careerReprocessOnly
          ? false
          : !gpPageFullySynced ||
            (allowQualiTimesRepair && isQualiConcluded) ||
            allowContentRepair ||
            careerStandingsBehind;

        if (roundFullySynced && needGpPage) {
          console.log(
            `Round ${round} (${raceName}) KV-synced but still in weekend repair window — checking qualifying times.`
          );
        }

        const markGpPageSectionSynced = async (section: GpPageSection) => {
          gpPageSectionState[section] = true;
          await markKvSynced(env.F1_WIKI_STATE, gpPageSectionKey(round, section));
        };

        const isGpPageSectionSynced = (section: GpPageSection): boolean =>
          gpPageSectionState[section] === true;

        const needSprintQuali = needGpPage && !!race.Sprint && isSprintQualiConcluded;
        const needQuali = needGpPage && isQualiConcluded;
        const needGpResults =
          needGpCareerTemplate ||
          needStats ||
          (needGpPage && isRaceConcluded) ||
          careerStandingsBehind;
        const needSprintResults = needSprintTemplate || (needGpPage && isSprintConcluded);
        const needStandings =
          needGpPage && (isRaceConcluded || isBackgroundTime || needSprintQuali || needQuali) ||
          careerStandingsBehind;
        const needDrivers = needGpPage && (
          isBackgroundTime ||
          isQualiConcluded ||
          isSprintQualiConcluded ||
          isSprintConcluded ||
          isRaceConcluded ||
          isFp1Concluded ||
          isFp2Concluded ||
          isFp3Concluded
        );

        let qualiResults: any[] = [];
        let gpResults: any[] = [];
        let sprintResults: any[] = [];
        let sprintQualiResults: any[] = [];
        let drivers: any[] = [];
        let currentDrivers: any[] = [];
        let prevDrivers: any = null;
        let currentConstructors: any[] = [];
        let prevConstructors: any = null;

        if (needQuali || needGpResults || needSprintResults || needStandings || needDrivers || needSprintQuali) {
          const roundData = await fetchRoundJolpicaData(
            year,
            round,
            {
              needQuali,
              needGpResults,
              needSprintResults,
              needStandings,
              needDrivers,
              hasSprint: !!race.Sprint,
              needSprintQuali,
              race,
            },
            apiCtx
          );
          qualiResults = roundData.qualiResults;
          gpResults = roundData.gpResults;
          sprintResults = roundData.sprintResults;
          sprintQualiResults = roundData.sprintQualiResults;
          drivers = roundData.drivers;
          currentDrivers = roundData.currentDrivers;
          prevDrivers = roundData.prevDrivers;
          currentConstructors = roundData.currentConstructors;
          prevConstructors = roundData.prevConstructors;
        }

        // --- 1. Smart Check for Grand Prix Career Results template ---
        if (!gpSessionCompleted) {
          console.log(`Round ${round} GP (${raceName}) not completed yet (ends: ${raceEndTime.toISOString()}). Skipping.`);
        } else if (gpResults.length > 0) {
          console.log(`Round ${round} GP has completed. Updating career results template if needed...`);
          const gpTitle = `Template:Career Results/${year} ${raceName}`;
          let gpWikitext = '';
          try {
            const pageInfo = await getPageContent(domain, gpTitle, undefined, apiEndpoint, proxySecret, env.F1_WIKI_STATE);
            if (pageInfo.exists) {
              gpWikitext = pageInfo.content;
            }
          } catch (e: any) {
            console.error(`  Error fetching GP template: ${e.message}`);
          }

          // Preserve any {{TD}} test-driver rows already on the Career Results template.
          const existingTestDrivers = extractTestDriversFromCareerResults(gpWikitext);
          const generatedWikitext = generateStintAwareWikiResultsText(
            gpResults,
            teamDriversRegistry,
            existingTestDrivers,
            false
          );
          const { wikitext: expectedWikitext, changed: mergeChanged } = mergeCareerResultsGpTemplate(
            gpWikitext,
            generatedWikitext
          );
          const stintAliasUpgrade = gpTemplateNeedsStintAliasUpgrade(gpWikitext, generatedWikitext);
          let gpTemplateUpdated = false;
          if (gpWikitext.trim() === expectedWikitext.trim()) {
            console.log(`  GP template already matches expected results.`);
            await markKvSynced(env.F1_WIKI_STATE, gpCareerKey);
          } else if (
            isPlaceholder(gpWikitext) ||
            gpCareerTemplateSynced ||
            stintReprocessPending ||
            stintAliasUpgrade
          ) {
            if (
              isPlaceholder(gpWikitext) ||
              mergeChanged ||
              stintReprocessPending ||
              stintAliasUpgrade
            ) {
              console.log(
                isPlaceholder(gpWikitext)
                  ? `  GP template is a placeholder. Auto-updating results...`
                  : stintReprocessPending
                    ? `  GP template stint-alias reprocess for round ${round}...`
                    : `  GP template merged update (stint aliases / manual row preservation)...`
              );
              const currentSession = await getSession();
              await editPage(
                domain,
                currentSession,
                gpTitle,
                expectedWikitext,
                stintReprocessPending
                  ? 'Automated stint-alias career results update'
                  : 'Automated merged career results update from Jolpi API',
                apiEndpoint
              );
              console.log(`  Updated GP template for round ${round}.`);
              await markKvSynced(env.F1_WIKI_STATE, gpCareerKey);
              gpTemplateUpdated = true;
            } else {
              console.log(`  GP template already matches after merge.`);
              await markKvSynced(env.F1_WIKI_STATE, gpCareerKey);
            }
          } else {
            console.log(`  GP template already has custom results on Fandom.`);
            await markKvSynced(env.F1_WIKI_STATE, gpCareerKey);
            gpTemplateUpdated = true;
          }

          // Once race results exist for the latest concluded GP, keep Career
          // Points/Position/Team_Position in lockstep with Championship Standings.
          // Never sync from an older round in the last-2 processing loop.
          if (
            !careerReprocessOnly &&
            shouldSyncCareerStandingsForRound({
              round,
              latestConcludedRound: latestConcluded,
              gpTemplateUpdated,
              careerStandingsBehind,
              allowContentRepair,
            })
          ) {
            if (gpTemplateUpdated || careerStandingsBehind) {
              await invalidateSeasonStandingsCache(year, apiCtx);
              await clearCareerStandingsSynced(env.F1_WIKI_STATE);
            }
            try {
              await syncCareerStandingsTemplates(env, getSession, apiCtx, {
                expectedRound: round,
                driverStandings: currentDrivers.length > 0 ? currentDrivers : undefined,
                constructorStandings: currentConstructors.length > 0 ? currentConstructors : undefined,
                teamDriversRegistry,
              });
            } catch (e: any) {
              console.error(`Failed to sync Career standings templates after round ${round} results:`, e.message);
            }
          }
        } else {
          console.log(`  No GP results for round ${round} yet.`);
        }

        // --- 2. Smart Check for Sprint Career Results template ---
        if (race.Sprint) {
          const sprintName = raceName.replace("Grand Prix", "Sprint");

          if (!isSprintConcluded) {
            console.log(`Round ${round} Sprint (${sprintName}) not completed yet (ends: ${sprintEndTime?.toISOString()}). Skipping.`);
          } else if (sprintResults.length > 0) {
            console.log(`Round ${round} Sprint has completed. Updating sprint template if needed...`);
            const sprintTitle = `Template:Career Results/${year} ${sprintName}`;
            let sprintWikitext = '';
            try {
              const pageInfo = await getPageContent(domain, sprintTitle, undefined, apiEndpoint, proxySecret, env.F1_WIKI_STATE);
              if (pageInfo.exists) {
                sprintWikitext = pageInfo.content;
              }
            } catch (e: any) {
              console.error(`  Error fetching Sprint template: ${e.message}`);
            }

            const generatedSprintWikitext = generateStintAwareWikiResultsText(
              sprintResults,
              teamDriversRegistry,
              [],
              true
            );
            const { wikitext: expectedSprintWikitext, changed: sprintMergeChanged } =
              mergeCareerResultsGpTemplate(sprintWikitext, generatedSprintWikitext);
            const sprintFormatFixNeeded = sprintTemplateNeedsPositionFormatFix(sprintWikitext);

            if (sprintWikitext.trim() === expectedSprintWikitext.trim()) {
              console.log(`  Sprint template already matches expected results.`);
              await markKvSynced(env.F1_WIKI_STATE, sprintCareerKey);
            } else if (
              isPlaceholder(sprintWikitext) ||
              sprintCareerTemplateSynced ||
              sprintFormatReprocessPending ||
              sprintFormatFixNeeded
            ) {
              if (
                isPlaceholder(sprintWikitext) ||
                sprintMergeChanged ||
                sprintFormatReprocessPending ||
                sprintFormatFixNeeded
              ) {
                console.log(
                  isPlaceholder(sprintWikitext)
                    ? `  Sprint template is a placeholder. Auto-updating results...`
                    : sprintFormatReprocessPending
                      ? `  Sprint template position-format reprocess for round ${round}...`
                      : `  Sprint template format/stint update for round ${round}...`
                );
                const currentSession = await getSession();
                await editPage(
                  domain,
                  currentSession,
                  sprintTitle,
                  expectedSprintWikitext,
                  sprintFormatReprocessPending
                    ? 'Automated sprint career results position-format fix'
                    : 'Automated Sprint results update from Jolpi API',
                  apiEndpoint
                );
                await markKvSynced(env.F1_WIKI_STATE, sprintCareerKey);
                console.log(`  Updated round ${round} Sprint career template.`);
              } else {
                console.log(`  Sprint template already matches after merge.`);
                await markKvSynced(env.F1_WIKI_STATE, sprintCareerKey);
              }
            } else {
              console.log(`  Sprint template already has custom results on Fandom.`);
              await markKvSynced(env.F1_WIKI_STATE, sprintCareerKey);
              console.log(`  Marked round ${round} Sprint career template as synced in KV (found existing results on Fandom).`);
            }
          }
        }

        // --- 3. Smart Check for Stats Templates ---
        if (!careerReprocessOnly && statsSyncEnabled && isRaceConcluded && gpResults.length > 0) {
          console.log(`GP results available. Running stats sync for round ${round}...`);
          await syncStatsTemplates(
            env,
            getSession,
            round,
            !!race.Sprint,
            isFinalRound,
            apiCtx,
            schedule,
            gpResults
          );
        } else if (!careerReprocessOnly && statsSyncEnabled && !isRaceConcluded) {
          console.log(`Round ${round} Stats Templates not completed yet. Skipping.`);
        }

        // --- 4. Smart Check for GP Page Sections ---
        if (!careerReprocessOnly) {
        if (gpPageFullySynced && !allowQualiTimesRepair) {
          console.log(`Round ${round} GP page sections already synced (KV cache). Skipping.`);
        } else {
          try {
            const gpPageTitle = `${year} ${raceName}`;
            console.log(`Checking GP page sections for: ${gpPageTitle}...`);

            const pageInfo = await getPageContent(domain, gpPageTitle, undefined, apiEndpoint, proxySecret, env.F1_WIKI_STATE);
            let currentContent = '';
            let isNewPage = false;

            if (pageInfo.exists) {
              currentContent = pageInfo.content;
            } else {
              console.log(`GP page ${gpPageTitle} does not exist on the wiki. Generating a blank GP page...`);
              if (drivers.length === 0) {
                drivers = await getDriversForRaceWithFallback(year, round, apiCtx);
              }
              const racingKey = getF1RacingKey(race.raceName);
              const officialName = await fetchOfficialRaceName(year, racingKey).catch(() => null);
              currentContent = generateBlankGPWikitext(race, drivers, officialName);
              isNewPage = true;
            }

            let updatedContent = currentContent;
            let changes: string[] = [];
            const pendingGpPageSections: GpPageSection[] = [];
            const queueGpPageSectionSynced = (section: GpPageSection) => {
              if (!pendingGpPageSections.includes(section)) {
                pendingGpPageSections.push(section);
              }
            };
            const raceResults = gpResults;
            const racingKey = getF1RacingKey(race.raceName);

            // If a prior edit is still pending, do not regenerate (avoids re-LLM / re-fetch).
            if (await loadPendingWikiEdit(env.F1_WIKI_STATE, gpPageTitle)) {
              console.log(
                `Skipping GP page section rebuild for ${gpPageTitle}: pending edit still awaiting successful publish`
              );
            } else {

            const needFp1 = needGpPage && isFp1Concluded;
            const needFp2 = needGpPage && !race.Sprint && isFp2Concluded;
            const needFp3 = needGpPage && !race.Sprint && isFp3Concluded;
            const needPracticeScrape = needFp1 || needFp2 || needFp3;
            const needEntryList = needDrivers && !isGpPageSectionSynced('entry_list');

            let fp1Results: Record<string, PracticeSessionData> | null = null;
            let fp2Results: Record<string, PracticeSessionData> | null = null;
            let fp3Results: Record<string, PracticeSessionData> | null = null;

            // Fetch and parse the FIA entry list PDF when Jolpica has no test drivers or metadata needs enrichment
            let pdfText: string | null = null;
            const fetchPdfIfNeeded = async (driversForPdf: typeof drivers) => {
              if (pdfText !== null) return pdfText;
              const jolpicaTestDrivers = detectTestDriversFromJolpica(driversForPdf);
              const needsPdf =
                jolpicaTestDrivers.length === 0 ||
                jolpicaTestDrivers.some(td => !td.number || td.flag === '{{FIA}}' || !td.constructorId);
              if (!needsPdf) return null;
              try {
                console.log(`Fetching FIA entry list PDF for ${year} ${raceName}...`);
                pdfText = await fetchFiaEntryListText(year, raceName);
                if (pdfText) {
                  console.log(`Successfully fetched and parsed FIA entry list PDF (${pdfText.length} chars).`);
                } else {
                  console.log(`FIA entry list PDF not found or could not be parsed.`);
                }
              } catch (e: any) {
                console.error(`Error parsing FIA entry list PDF: ${e.message}`);
              }
              return pdfText;
            };

            // --- 1. Verify and Sync Entry List ---
            if (needEntryList && !isNewPage) {
              if (drivers.length === 0) {
                drivers = await getDriversForRaceWithFallback(year, round, apiCtx);
              }
              await fetchPdfIfNeeded(drivers);
              const resolvedTestDrivers = resolveTestDriversForRace(drivers, { pdfText });
              // Avoid writing previous-round Jolpica juniors before PDF/FP1 corroboration.
              if (isWeakTestDriverList(resolvedTestDrivers)) {
                console.log(
                  `Entry List sync for ${gpPageTitle}: ignoring weak Jolpica-only test drivers (${resolvedTestDrivers.map(td => td.name).join(', ')})`
                );
                const entryListUpdate = updateEntryListTableIfNeeded(updatedContent, drivers, []);
                if (entryListUpdate.changed) {
                  updatedContent = entryListUpdate.updatedWikitext;
                  changes.push("Entry List");
                }
              } else {
                console.log(`Verifying/updating Entry List table for ${gpPageTitle}...`);
                const entryListUpdate = updateEntryListTableIfNeeded(updatedContent, drivers, resolvedTestDrivers);
                if (entryListUpdate.changed) {
                  updatedContent = entryListUpdate.updatedWikitext;
                  changes.push("Entry List");
                }
                await saveCachedTestDrivers(env.F1_WIKI_STATE, round, resolvedTestDrivers);
                // Keep Career Results in sync with Entry List test drivers (e.g. |Jak Crawford = {{TD}}).
                await syncCareerResultsTestDrivers({
                  year,
                  raceName,
                  testDrivers: resolvedTestDrivers,
                  domain,
                  apiEndpoint,
                  proxySecret,
                  kvState: env.F1_WIKI_STATE,
                  getSession,
                });
              }
              // Entry list verified this run — only commit KV after a successful page publish
              // when the page will be edited; otherwise mark immediately (no edit pending).
              if (changes.includes('Entry List')) {
                queueGpPageSectionSynced('entry_list');
              } else {
                await markGpPageSectionSynced('entry_list');
              }
            } else if (isNewPage) {
              queueGpPageSectionSynced('entry_list');
            }

            // --- 2. Practice Scrapes & Practice Results Section ---
            if (needPracticeScrape) {
              if (drivers.length === 0) {
                drivers = await getDriversForRaceWithFallback(year, round, apiCtx);
              }

              const [fp1Fetch, fp2Fetch, fp3Fetch] = await Promise.all([
                needFp1
                  ? getPracticeSessionWithFallback(year, round, raceName, race, 1, drivers, apiCtx).catch(() => null)
                  : Promise.resolve(null),
                needFp2
                  ? getPracticeSessionWithFallback(year, round, raceName, race, 2, drivers, apiCtx).catch(() => null)
                  : Promise.resolve(null),
                needFp3
                  ? getPracticeSessionWithFallback(year, round, raceName, race, 3, drivers, apiCtx).catch(() => null)
                  : Promise.resolve(null),
              ]);

              fp1Results = fp1Fetch?.data ?? null;
              fp2Results = fp2Fetch?.data ?? null;
              fp3Results = fp3Fetch?.data ?? null;
              const usedF1comFallback = [fp1Fetch, fp2Fetch, fp3Fetch].some(f => f?.source === 'f1com');
              const rawHadGluedTlas = [fp1Fetch, fp2Fetch, fp3Fetch].some(f => f?.rawHadGluedTlas);

              await fetchPdfIfNeeded(drivers);
              // Allowlist from PDF + FP1 participants + resolved list. Do not trust Jolpica-only
              // names from previous-round driver fallback (drops real FP1 times like Jak Crawford).
              const fp1Detected = detectTestDriversFromFp1(drivers, fp1Results, pdfText);
              const resolvedTestDrivers = resolveTestDriversForRace(drivers, { pdfText, fp1: fp1Results });
              const cachedTestDrivers = await loadCachedTestDrivers(env.F1_WIKI_STATE, round);
              const testDriversForPractice = mergeTestDriverCaches(
                resolvedTestDrivers,
                cachedTestDrivers
              );
              if (
                testDriversForPractice.length > 0 &&
                !isWeakTestDriverList(testDriversForPractice)
              ) {
                await saveCachedTestDrivers(env.F1_WIKI_STATE, round, testDriversForPractice);
              }
              const testDriverKeys = buildTestDriverNameKeys([
                ...testDriversForPractice,
                ...fp1Detected,
              ]);
              const raceDriverKeys = buildRaceDriverKeys(drivers);

              const filterSessionResults = (sessionData: Record<string, PracticeSessionData> | null) => {
                if (!sessionData) return;
                for (const driverName of Object.keys(sessionData)) {
                  if (!isRaceDriver(driverName, raceDriverKeys)) {
                    const knownTestDriver =
                      isKnownTestDriver(driverName, testDriverKeys) ||
                      (pdfText ? isDriverListedInFiaPdf(driverName, pdfText, drivers) : false);
                    if (!knownTestDriver) {
                      console.log(`Filtering out test driver ${driverName} from practice results because they are not on the entry list.`);
                      delete sessionData[driverName];
                    }
                  }
                }
              };

              filterSessionResults(fp1Results);
              filterSessionResults(fp2Results);
              filterSessionResults(fp3Results);

              const hasAnyPracticeData =
                (fp1Results && Object.keys(fp1Results).length > 0) ||
                (fp2Results && Object.keys(fp2Results).length > 0) ||
                (fp3Results && Object.keys(fp3Results).length > 0);

              if (hasAnyPracticeData) {
                const practiceWikitext = generatePracticeWikitext(
                  drivers,
                  qualiResults.length > 0 ? qualiResults : null,
                  fp1Results,
                  fp2Results,
                  fp3Results,
                  {
                    hasSprint: !!race.Sprint,
                    pdfText,
                    testDrivers: testDriversForPractice,
                  }
                );

                const bestPracticeHeader = findBestHeader(
                  updatedContent,
                  [
                    "=== Practice Results ===",
                    "==== Practice Results ====",
                    "===Practice Results===",
                  ],
                  "=== Practice Results ==="
                );

                if (
                  shouldSkipDegradedPracticeOverwrite(updatedContent, practiceWikitext, {
                    usedF1comFallback,
                    rawHadGluedTlas,
                  })
                ) {
                  console.log(
                    `Skipping Practice Results overwrite for ${gpPageTitle}: regenerated content looks degraded vs existing section`
                  );
                } else {
                  const newPracticeContent = replaceSectionWikitext(updatedContent, bestPracticeHeader, practiceWikitext);
                  const practiceChanged = newPracticeContent !== updatedContent;
                  if (practiceChanged) {
                    updatedContent = newPracticeContent;
                    changes.push("Practice Results");
                  }

                  if (needFp1 && fp1Results && Object.keys(fp1Results).length > 0 && !isGpPageSectionSynced('practice_results_fp1')) {
                    if (practiceChanged || changes.length > 0) {
                      queueGpPageSectionSynced('practice_results_fp1');
                    } else {
                      await markGpPageSectionSynced('practice_results_fp1');
                    }
                  }
                  if (needFp2 && fp2Results && Object.keys(fp2Results).length > 0 && !isGpPageSectionSynced('practice_results_fp2')) {
                    if (practiceChanged || changes.length > 0) {
                      queueGpPageSectionSynced('practice_results_fp2');
                    } else {
                      await markGpPageSectionSynced('practice_results_fp2');
                    }
                  }
                  if (needFp3 && fp3Results && Object.keys(fp3Results).length > 0 && !isGpPageSectionSynced('practice_results_fp3')) {
                    if (practiceChanged || changes.length > 0) {
                      queueGpPageSectionSynced('practice_results_fp3');
                    } else {
                      await markGpPageSectionSynced('practice_results_fp3');
                    }
                  }
                }
              }

              if (needFp1 && fp1Results && Object.keys(fp1Results).length > 0) {
                const fp1TestDrivers = mergeTestDriverCaches(
                  resolveTestDriversForRace(drivers, { pdfText, fp1: fp1Results }),
                  testDriversForPractice
                );
                // Skip weak Jolpica-only lists so cron does not flip-flop the entry list every run.
                if (fp1TestDrivers.length > 0 && !isWeakTestDriverList(fp1TestDrivers)) {
                  await saveCachedTestDrivers(env.F1_WIKI_STATE, round, fp1TestDrivers);
                  for (const td of fp1TestDrivers) {
                    if (!td.flag || td.flag === '{{FIA}}') {
                      await appendKvWarning(
                        env.F1_WIKI_STATE,
                        'missing_test_driver_flags',
                        `Unknown nationality for test driver ${td.name} (Round ${round} ${raceName})`
                      );
                    }
                  }
                  console.log(`Safely merging FP1 test drivers into Entry List table for ${gpPageTitle}...`);
                  const entryListUpdate = updateEntryListTableIfNeeded(updatedContent, drivers, fp1TestDrivers);
                  if (entryListUpdate.changed) {
                    updatedContent = entryListUpdate.updatedWikitext;
                    changes.push("Entry List (Test Drivers)");
                    queueGpPageSectionSynced('entry_list');
                  }
                  await syncCareerResultsTestDrivers({
                    year,
                    raceName,
                    testDrivers: fp1TestDrivers,
                    domain,
                    apiEndpoint,
                    proxySecret,
                    kvState: env.F1_WIKI_STATE,
                    getSession,
                  });
                } else if (isWeakTestDriverList(fp1TestDrivers)) {
                  console.log(
                    `Skipping Entry List test-driver update for ${gpPageTitle}: unresolved Jolpica-only list (${fp1TestDrivers.map(td => td.name).join(', ')})`
                  );
                }
              }

              const fpReportSections: Array<{
                header: string;
                title: string;
                section: GpPageSection;
                sessionName: string;
                results: Record<string, PracticeSessionData> | null;
                required: boolean;
              }> = [
                { header: "=== FP1 ===", title: "FP1", section: 'fp1_report', sessionName: 'FP1', results: fp1Results, required: needFp1 },
                { header: "=== FP2 ===", title: "FP2", section: 'fp2_report', sessionName: 'FP2', results: fp2Results, required: needFp2 },
                { header: "=== FP3 ===", title: "FP3", section: 'fp3_report', sessionName: 'FP3', results: fp3Results, required: needFp3 },
              ];

              let practicePromptContext: string | null = null;

              const fpReportSectionsToGenerate = [];
              for (const sec of fpReportSections) {
                if (!sec.required) continue;
                if (!sec.results || Object.keys(sec.results).length === 0) continue;

                const sectionContent = getSectionContent(updatedContent, sec.header);
                if (!isSectionEmptyOrPlaceholder(sectionContent)) {
                  if (!isGpPageSectionSynced(sec.section)) {
                    await markGpPageSectionSynced(sec.section);
                  }
                  continue;
                }
                if (isGpPageSectionSynced(sec.section)) {
                  console.log(
                    `  ${sec.title} KV flag set but section is still empty/placeholder; re-generating...`
                  );
                  gpPageSectionState[sec.section] = false;
                }
                fpReportSectionsToGenerate.push(sec);
              }

              if (fpReportSectionsToGenerate.length > 0) {
                if (!practicePromptContext) {
                  practicePromptContext = generatePromptContext(
                    race,
                    drivers,
                    { driverStandings: prevDrivers || [], constructorStandings: prevConstructors || [] },
                    qualiResults,
                    sprintResults,
                    raceResults,
                    { fp1: fp1Results, fp2: fp2Results, fp3: fp3Results },
                    sprintQualiResults
                  );
                }

                console.log(`Generating ${fpReportSectionsToGenerate.length} FP reports in parallel...`);
                const reports = await Promise.all(
                  fpReportSectionsToGenerate.map(async (sec) => {
                    try {
                      const text = await generateReportForSection(env, sec.title, practicePromptContext!, {
                        year,
                        racingKey,
                        sessionName: sec.sessionName,
                      });
                      return { sec, text };
                    } catch (err: any) {
                      console.error(`Failed to generate report for ${sec.title}:`, err.message);
                      return { sec, text: null };
                    }
                  })
                );

                for (const { sec, text } of reports) {
                  if (text && text.length > 10) {
                    const replaced = replaceSectionWikitext(updatedContent, sec.header, text);
                    if (replaced !== updatedContent) {
                      updatedContent = replaced;
                      changes.push(`${sec.title} Report`);
                      queueGpPageSectionSynced(sec.section);
                    }
                  }
                }
              }
            }

            if (isQualiConcluded || isSprintQualiConcluded || isSprintConcluded || isRaceConcluded) {
              const sprintQualiHeaderCandidates = [
                "====Sprint Qualifying Results====",
                "==== Sprint Qualifying Results ====",
                "=== Sprint Qualifying ===",
                "===Sprint Qualifying===",
              ];
              const sprintQualiOnWiki = sprintQualiHeaderCandidates.some(header =>
                pageContainsHeader(updatedContent, header)
              );
              const needsSprintQualiSync =
                race.Sprint &&
                isSprintQualiConcluded &&
                sprintQualiResults &&
                sprintQualiResults.length > 0 &&
                (!isGpPageSectionSynced('sprint_qualifying') || !sprintQualiOnWiki);

              if (needsSprintQualiSync) {
                if (isGpPageSectionSynced('sprint_qualifying') && !sprintQualiOnWiki) {
                  console.log('  Sprint Qualifying KV flag set but section missing on wiki; re-syncing...');
                }
                const sprintQualiWikitext = generateSprintQualifyingWikitext(sprintQualiResults);
                const bestSprintQualiHeader = findBestHeader(updatedContent, sprintQualiHeaderCandidates, "====Sprint Qualifying Results====");
                const newContent = replaceSectionWikitext(updatedContent, bestSprintQualiHeader, sprintQualiWikitext);
                if (newContent !== updatedContent) {
                  updatedContent = newContent;
                  changes.push("Sprint Qualifying Results");
                }
                pendingGpPageSections.push('sprint_qualifying');
              }

              if (isQualiConcluded && qualiResults && hasQualifyingSessionTimes(qualiResults)) {
                const qualiHeaderCandidates = [
                  "=== Qualifying Results ===",
                  "==== Qualifying Results ====",
                  "=== Qualifying ===",
                  "==== Qualifying ===",
                  "===Qualifying Results===",
                  "===Qualifying===",
                ];
                const bestQualiHeader = findBestHeader(updatedContent, qualiHeaderCandidates, "=== Qualifying Results ===");
                const existingQualiSection = getSectionContent(updatedContent, bestQualiHeader);
                const qualiTimesOnWiki = qualifyingWikitextHasLapTimes(existingQualiSection);
                const needsQualiSync = !isGpPageSectionSynced('qualifying') || !qualiTimesOnWiki;

                if (needsQualiSync) {
                  if (isGpPageSectionSynced('qualifying') && !qualiTimesOnWiki) {
                    console.log('  Qualifying KV flag set but session times missing on wiki; re-syncing...');
                  }
                  const qualifyingWikitext = generateQualifyingWikitext(qualiResults);
                  const newContent = replaceSectionWikitext(updatedContent, bestQualiHeader, qualifyingWikitext);
                  if (newContent !== updatedContent) {
                    updatedContent = newContent;
                    changes.push("Qualifying Results");
                  }
                  pendingGpPageSections.push('qualifying');
                }

                if (!isGpPageSectionSynced('grid') || needsQualiSync) {
                  const gridWikitext = generateGridWikitext(qualiResults);
                  const bestGridHeader = findBestHeader(updatedContent, ["==== Starting Grid ====", "=== Starting Grid ===", "==== Race Grid ====", "=== Race Grid ===", "===Grid===", "==== Grid ====", "=== Grid ==="], "==== Starting Grid ====");
                  const newGridContent = replaceSectionWikitext(updatedContent, bestGridHeader, gridWikitext);
                  if (newGridContent !== updatedContent) {
                    updatedContent = newGridContent;
                    changes.push("Starting Grid");
                  }
                  pendingGpPageSections.push('grid');
                }
              } else if (isQualiConcluded && qualiResults && qualiResults.length > 0) {
                console.log('  Qualifying results present without session times — skipping wiki sync until times are available.');
              }

              if (race.Sprint && isSprintConcluded && sprintResults && sprintResults.length > 0 && !isGpPageSectionSynced('sprint_results')) {
                const sprintWikitext = generateRaceWikitext(sprintResults, true);
                const bestSprintHeader = findBestHeader(updatedContent, ["=== Sprint Results ===", "==== Sprint Results ====", "=== Sprint ==="], "=== Sprint Results ===");
                const newContent = replaceSectionWikitext(updatedContent, bestSprintHeader, sprintWikitext);
                if (newContent !== updatedContent) {
                  updatedContent = newContent;
                  changes.push("Sprint Results");
                  queueGpPageSectionSynced('sprint_results');
                } else {
                  await markGpPageSectionSynced('sprint_results');
                }
              }

              if (isRaceConcluded && raceResults && raceResults.length > 0 && !isGpPageSectionSynced('race_results')) {
                const raceWikitext = generateRaceWikitext(raceResults, false);
                const bestRaceHeader = findBestHeader(updatedContent, ["=== Race Results ===", "==== Race Results ====", "=== Results ===", "===Results===", "=== Race ==="], "=== Race Results ===");
                const newContent = replaceSectionWikitext(updatedContent, bestRaceHeader, raceWikitext);
                if (newContent !== updatedContent) {
                  updatedContent = newContent;
                  changes.push("Race Results");
                  queueGpPageSectionSynced('race_results');
                } else {
                  await markGpPageSectionSynced('race_results');
                }
              }

              if (
                isRaceConcluded &&
                raceResults &&
                raceResults.length > 0 &&
                currentDrivers &&
                currentDrivers.length > 0 &&
                currentConstructors &&
                currentConstructors.length > 0 &&
                (!isGpPageSectionSynced('standings') ||
                  // Weekend repair: standings may have been synced from pre-result Jolpica
                  // data (prior-round points). Re-apply once race results are present.
                  ((allowQualiTimesRepair || allowContentRepair) && isGpPageSectionSynced('standings')))
              ) {
                const standingsWikitext = generateStandingsWikitext(
                  currentDrivers,
                  prevDrivers,
                  currentConstructors,
                  prevConstructors
                );
                const bestStandingsHeader = findBestHeader(updatedContent, ["== Standings ==", "==Standings==", "=== Standings ===", "===Standings==="], "== Standings ==");
                const newContent = replaceSectionWikitext(updatedContent, bestStandingsHeader, standingsWikitext);
                if (newContent !== updatedContent) {
                  updatedContent = newContent;
                  changes.push("Championship Standings");
                  if (isGpPageSectionSynced('standings')) {
                    console.log(
                      `  Re-synced Championship Standings during weekend repair window (race results available).`
                    );
                  }
                  queueGpPageSectionSynced('standings');
                } else if (!isGpPageSectionSynced('standings')) {
                  await markGpPageSectionSynced('standings');
                }
              }

              const shouldUpdateInfobox =
                !isGpPageSectionSynced('infobox') &&
                (isQualiConcluded || isSprintQualiConcluded || isSprintConcluded || isRaceConcluded);

              if (shouldUpdateInfobox) {
                const infoboxUpdates: Record<string, string> = {};

                if (isQualiConcluded && qualiResults && hasQualifyingSessionTimes(qualiResults)) {
                  const poleSitter = qualiResults[0];
                  if (poleSitter) {
                    const poleName = `${poleSitter.driver.givenName} ${poleSitter.driver.familyName}`;
                    const poleNation = getNationalityCode(poleSitter.driver.nationality);
                    const poleTeam = getTeamTemplate(poleSitter.constructor.constructorId, poleSitter.constructor.name);
                    const poleTime = poleSitter.Q3 || poleSitter.Q2 || poleSitter.Q1 || "";

                    infoboxUpdates["pole"] = poleName;
                    infoboxUpdates["polenation"] = poleNation;
                    infoboxUpdates["poleteam"] = poleTeam;
                    if (poleTime) {
                      infoboxUpdates["poletime"] = poleTime;
                    }
                  }
                }

                if (race.Sprint && isSprintQualiConcluded && sprintQualiResults && sprintQualiResults.length > 0) {
                  const sprintPoleSitter = sprintQualiResults[0];
                  if (sprintPoleSitter) {
                    infoboxUpdates["sprintpole"] = `${sprintPoleSitter.driver.givenName} ${sprintPoleSitter.driver.familyName}`;
                    infoboxUpdates["sprintpoleteam"] = getTeamTemplate(
                      sprintPoleSitter.constructor.constructorId,
                      sprintPoleSitter.constructor.name
                    );
                    const sprintPoleTime = sprintPoleSitter.Q3 || sprintPoleSitter.Q2 || sprintPoleSitter.Q1 || "";
                    if (sprintPoleTime) {
                      infoboxUpdates["sprintpoletime"] = sprintPoleTime;
                    }
                  }
                }

                if (race.Sprint && isSprintConcluded && sprintResults && sprintResults.length > 0) {
                  const sprintWinner = sprintResults.find(r => r.position === "1");
                  const sprintSecond = sprintResults.find(r => r.position === "2");
                  const sprintThird = sprintResults.find(r => r.position === "3");
                  const sprintPole = sprintResults.find(r => r.grid === "1");

                  if (sprintWinner) {
                    infoboxUpdates["sprintwinner"] = `${sprintWinner.driver.givenName} ${sprintWinner.driver.familyName}`;
                  }
                  if (sprintSecond) {
                    infoboxUpdates["sprintsecond"] = `${sprintSecond.driver.givenName} ${sprintSecond.driver.familyName}`;
                  }
                  if (sprintThird) {
                    infoboxUpdates["sprintthird"] = `${sprintThird.driver.givenName} ${sprintThird.driver.familyName}`;
                  }
                  if (sprintPole) {
                    infoboxUpdates["sprintpole"] = `${sprintPole.driver.givenName} ${sprintPole.driver.familyName}`;
                    infoboxUpdates["sprintpoleteam"] = getTeamTemplate(sprintPole.constructor.constructorId, sprintPole.constructor.name);
                  }
                }

                if (isRaceConcluded && raceResults && raceResults.length > 0) {
                  const winner = raceResults.find(r => r.position === "1");
                  const second = raceResults.find(r => r.position === "2");
                  const third = raceResults.find(r => r.position === "3");
                  const flDriver = raceResults.find(r => r.FastestLap && r.FastestLap.rank === "1");

                  if (winner) {
                    infoboxUpdates["winner"] = `${winner.driver.givenName} ${winner.driver.familyName}`;
                    infoboxUpdates["winnernation"] = getNationalityCode(winner.driver.nationality);
                    infoboxUpdates["winnerteam"] = getTeamTemplate(winner.constructor.constructorId, winner.constructor.name);
                  }
                  if (second) {
                    infoboxUpdates["second"] = `${second.driver.givenName} ${second.driver.familyName}`;
                    infoboxUpdates["secondnation"] = getNationalityCode(second.driver.nationality);
                    infoboxUpdates["secondteam"] = getTeamTemplate(second.constructor.constructorId, second.constructor.name);
                  }
                  if (third) {
                    infoboxUpdates["third"] = `${third.driver.givenName} ${third.driver.familyName}`;
                    infoboxUpdates["thirdnation"] = getNationalityCode(third.driver.nationality);
                    infoboxUpdates["thirdteam"] = getTeamTemplate(third.constructor.constructorId, third.constructor.name);
                  }
                  if (flDriver && flDriver.FastestLap) {
                    infoboxUpdates["fastestlapdriver"] = `${flDriver.driver.givenName} ${flDriver.driver.familyName}`;
                    infoboxUpdates["fastestlapnation"] = getNationalityCode(flDriver.driver.nationality);
                    infoboxUpdates["fastestlapteam"] = getTeamTemplate(flDriver.constructor.constructorId, flDriver.constructor.name);
                    infoboxUpdates["fastestlap"] = flDriver.FastestLap.Time.time;
                    infoboxUpdates["fastestlapnumber"] = flDriver.FastestLap.lap;
                  }
                }

                if (Object.keys(infoboxUpdates).length > 0) {
                  const range = findInfoboxRange(updatedContent);
                  if (range) {
                    let infobox = range.content;
                    let infoboxChanged = false;
                    for (const [key, val] of Object.entries(infoboxUpdates)) {
                      const currentValue = getInfoboxParameterValue(infobox, key);
                      if (!isInfoboxParameterEmpty(currentValue)) {
                        console.log(`  Infobox |${key}| already set (${currentValue}). Skipping to preserve existing value.`);
                        continue;
                      }
                      const updatedInfobox = updateParameterInInfobox(infobox, key, val);
                      if (updatedInfobox !== infobox) {
                        infobox = updatedInfobox;
                        infoboxChanged = true;
                      }
                    }
                    if (infoboxChanged) {
                      updatedContent = updatedContent.slice(0, range.start) + infobox + updatedContent.slice(range.end);
                      changes.push("Infobox");
                    }
                  }
                }

                if (isRaceConcluded) {
                  const hasQualiData = !!(qualiResults && hasQualifyingSessionTimes(qualiResults));
                  const hasSprintData = !!(race.Sprint && sprintResults && sprintResults.length > 0);
                  const hasRaceData = !!(raceResults && raceResults.length > 0);

                  if (isInfoboxSyncComplete(updatedContent, { hasQualiData, hasSprintData, hasRaceData })) {
                    if (changes.includes('Infobox')) {
                      queueGpPageSectionSynced('infobox');
                    } else {
                      await markGpPageSectionSynced('infobox');
                    }
                  } else {
                    console.log('  Infobox incomplete for race weekend — will retry on next cron run.');
                  }
                }
              }

              const reportSections: Array<{
                header: string;
                title: string;
                section: GpPageSection;
                check: () => boolean;
                sessionName?: string;
              }> = [
                { header: "==Background==", title: "Background", section: 'background_report', check: () => isBackgroundTime },
                { header: "=== Sprint Qualifying ===", title: "Sprint Qualifying", section: 'sprint_qualifying_report', sessionName: 'Sprint Qualifying', check: () => !!race.Sprint && isSprintQualiConcluded && !!sprintQualiResults && sprintQualiResults.length > 0 },
                { header: "=== Q1 ===", title: "Q1", section: 'q1_report', check: () => isQualiConcluded && !!qualiResults && hasQualifyingSessionTimes(qualiResults) },
                { header: "=== Q2 ===", title: "Q2", section: 'q2_report', check: () => isQualiConcluded && !!qualiResults && hasQualifyingSessionTimes(qualiResults) },
                { header: "=== Q3 ===", title: "Q3", section: 'q3_report', check: () => isQualiConcluded && !!qualiResults && hasQualifyingSessionTimes(qualiResults) },
                { header: "=== Sprint Report ===", title: "Sprint Report", section: 'sprint_report', check: () => !!race.Sprint && isSprintConcluded && !!sprintResults && sprintResults.length > 0 },
                { header: "== Race == ", title: "Race Report", section: 'race_report', check: () => isRaceConcluded && !!raceResults && raceResults.length > 0 },
              ];

              let promptContext: string | null = null;

              const reportSectionsToGenerate: typeof reportSections = [];
              for (const sec of reportSections) {
                if (!sec.check()) {
                  continue;
                }

                const sectionContent = getSectionContent(updatedContent, sec.header);
                if (!isSectionEmptyOrPlaceholder(sectionContent)) {
                  if (!isGpPageSectionSynced(sec.section)) {
                    console.log(`Section ${sec.title} already has custom content. Skipping to preserve human edits.`);
                    await markGpPageSectionSynced(sec.section);
                  }
                  continue;
                }

                if (isGpPageSectionSynced(sec.section)) {
                  console.log(
                    `  ${sec.title} KV flag set but section is still empty/placeholder; re-generating...`
                  );
                  gpPageSectionState[sec.section] = false;
                }
                reportSectionsToGenerate.push(sec);
              }

              if (reportSectionsToGenerate.length > 0) {
                if (!promptContext) {
                  const standingsData = {
                    driverStandings: prevDrivers || [],
                    constructorStandings: prevConstructors || []
                  };
                  promptContext = generatePromptContext(
                    race,
                    drivers,
                    standingsData,
                    qualiResults,
                    sprintResults,
                    raceResults,
                    undefined,
                    sprintQualiResults
                  );
                }

                console.log(`Generating ${reportSectionsToGenerate.length} session reports in parallel...`);
                const reports = await Promise.all(
                  reportSectionsToGenerate.map(async (sec) => {
                    try {
                      const text = await generateReportForSection(
                        env,
                        sec.title,
                        promptContext!,
                        sec.sessionName ? { year, racingKey, sessionName: sec.sessionName } : undefined
                      );
                      return { sec, text };
                    } catch (err: any) {
                      console.error(`Failed to generate report for ${sec.title}:`, err.message);
                      return { sec, text: null };
                    }
                  })
                );

                for (const { sec, text } of reports) {
                  if (text && text.length > 10) {
                    let reportText = text;
                    if (sec.title === "Background") {
                      const sectionContent = getSectionContent(updatedContent, sec.header);
                      const { weatherTemplate, tyresTemplate } = extractBackgroundTemplates(sectionContent);
                      const weatherPart = weatherTemplate || (race.Sprint ? `{{WeatherSprint/2023\n| fp1 = \n| quali = \n| Sprint_shootout = \n| sprint = \n| race = \n}}` : `{{Weather|fp1=|fp2=|fp3=|qualification=|race=}}`);
                      const tyresPart = tyresTemplate || `{{AvailableTyres/2023|H=|M=|S=}}`;
                      reportText = `${weatherPart}${tyresPart}\n${reportText}`;
                    }

                    const replaced = replaceSectionWikitext(updatedContent, sec.header, reportText);
                    if (replaced !== updatedContent) {
                      updatedContent = replaced;
                      changes.push(`${sec.title} Report`);
                      queueGpPageSectionSynced(sec.section);
                    }
                  }
                }
              }
            }

            // If there are changes, or if it is a new page, save/create the GP page
            if (changes.length > 0 || isNewPage) {
              console.log(`  Publishing GP page for ${gpPageTitle}: ${isNewPage ? 'Creating new page' : `Updating sections: ${changes.join(', ')}`}`);
              const currentSession = await getSession();
              const editSummary = isNewPage
                ? `Automated creation of GP page${changes.length > 0 ? ` with updates: ${changes.join(', ')}` : ''}`
                : `Automated update of GP page sections: ${changes.join(', ')}`;
              const editResult = await editPageWithRetry(
                domain,
                currentSession,
                gpPageTitle,
                updatedContent,
                editSummary,
                apiEndpoint,
                {
                  persistOnFailure: true,
                  meta: {
                    gpRound: round,
                    gpSections: [...pendingGpPageSections],
                  },
                }
              );
              if (editResult === 'published') {
                console.log(`  Successfully published ${gpPageTitle}!`);
                for (const section of pendingGpPageSections) {
                  await markGpPageSectionSynced(section);
                }
              } else {
                console.log(
                  `  Edit for ${gpPageTitle} deferred to KV after retry; will republish on next cron without regenerating`
                );
              }
            } else {
              console.log(`  No updates needed for GP page ${gpPageTitle} sections.`);
              for (const section of pendingGpPageSections) {
                await markGpPageSectionSynced(section);
              }
            }

            } // end: no pending edit rebuild skip
          } catch (e: any) {
            console.error(`Error updating GP page sections for round ${round}:`, e.message);
          }
        }
        }
      }

      if (stintReprocessPending && env.F1_WIKI_STATE) {
        await markCareerStintReprocessComplete(env.F1_WIKI_STATE);
        console.log('Marked 2026 career GP stint-alias reprocess v2 as complete.');
      }
      if (sprintFormatReprocessPending && env.F1_WIKI_STATE) {
        await markSprintCareerFormatReprocessComplete(env.F1_WIKI_STATE);
        console.log('Marked 2026 sprint career position-format reprocess as complete.');
      }

      console.log(`Scheduled sync completed successfully! Jolpica API calls this run: ${apiCtx.apiCallCount}`);
    } catch (e: any) {
      console.error("Scheduled sync failed:", e.message);
    } finally {
      if (lockHeld) {
        await releaseCronSyncLock(env.F1_WIKI_STATE, lockOwner);
      }
      await endKvInvocation(env.F1_WIKI_STATE);
    }
  }
  }
);

// --- HELPER FUNCTIONS FOR SCHEDULED SYNC ---

function getPracticeEndTime(practice?: { date: string; time?: string }): Date | null {
  if (!practice?.date) return null;
  const start = new Date(`${practice.date}T${practice.time || "00:00:00Z"}`);
  return new Date(start.getTime() + 60 * 60 * 1000);
}

export function findInfoboxRange(wikitext: string): { start: number; end: number; content: string } | null {
  const match = wikitext.match(/\{\{\s*Infobox[ _][a-zA-Z_]+/);
  if (!match || match.index === undefined) return null;

  const start = match.index;
  let braceCount = 0;
  let end = -1;

  for (let i = start; i < wikitext.length; i++) {
    if (wikitext[i] === '{' && wikitext[i + 1] === '{') {
      braceCount++;
      i++; // skip next brace
    } else if (wikitext[i] === '}' && wikitext[i + 1] === '}') {
      braceCount--;
      i++; // skip next brace
      if (braceCount === 0) {
        end = i + 1;
        break;
      }
    }
  }

  if (end === -1) return null;
  return { start, end, content: wikitext.slice(start, end) };
}

function parseInfoboxParamLine(line: string): { name: string; eqIndex: number } | null {
  const pipeIndex = line.indexOf('|');
  if (pipeIndex === -1) return null;
  const eqIndex = line.indexOf('=', pipeIndex);
  if (eqIndex === -1) return null;
  const name = line.slice(pipeIndex + 1, eqIndex).trim();
  return { name, eqIndex };
}

function findInfoboxParamLineIndex(lines: string[], key: string): number {
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseInfoboxParamLine(lines[i]);
    if (parsed && parsed.name === key) return i;
  }
  return -1;
}

export function getInfoboxParameterValue(infobox: string, key: string): string | null {
  const lines = infobox.split(/\r?\n/);
  for (const line of lines) {
    const parsed = parseInfoboxParamLine(line);
    if (parsed && parsed.name === key) {
      return line.slice(parsed.eqIndex + 1).trim();
    }
  }
  return null;
}

export function isInfoboxParameterEmpty(value: string | null): boolean {
  if (value === null) return true;
  return value.trim().length === 0;
}

/** True when all infobox fields for a concluded race weekend are populated. */
export function isInfoboxSyncComplete(
  wikitext: string,
  options: {
    hasQualiData: boolean;
    hasSprintData: boolean;
    hasRaceData: boolean;
  }
): boolean {
  // KV infobox sync is only marked after the GP; partial sprint/quali updates run earlier.
  if (!options.hasRaceData) {
    return false;
  }

  const range = findInfoboxRange(wikitext);
  if (!range) {
    return false;
  }

  const infobox = range.content;
  const requiredKeys: string[] = ['winner'];

  if (options.hasQualiData) {
    requiredKeys.push('pole');
  }
  if (options.hasSprintData) {
    requiredKeys.push('sprintwinner', 'sprintsecond', 'sprintthird', 'sprintpole');
  }

  return requiredKeys.every(
    (key) => !isInfoboxParameterEmpty(getInfoboxParameterValue(infobox, key))
  );
}

export function updateParameterInInfobox(infobox: string, key: string, value: string): string {
  const lines = infobox.split(/\r?\n/);
  const lineIndex = findInfoboxParamLineIndex(lines, key);

  if (lineIndex >= 0) {
    const line = lines[lineIndex];
    const parsed = parseInfoboxParamLine(line);
    if (parsed) {
      lines[lineIndex] = line.slice(0, parsed.eqIndex + 1) + ' ' + value;
      return lines.join('\n');
    }
  }

  // Parameter does not exist — insert before the closing }}
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === '}}') {
      lines.splice(i, 0, `| ${key} = ${value}`);
      return lines.join('\n');
    }
  }

  const closingIndex = infobox.lastIndexOf('}}');
  if (closingIndex !== -1) {
    return infobox.slice(0, closingIndex) + `|${key}=${value}` + infobox.slice(closingIndex);
  }

  return infobox;
}

export function findBestHeader(fullText: string, options: string[], defaultHeader: string): string {
  for (const opt of options) {
    if (pageContainsHeader(fullText, opt.trim())) {
      return opt;
    }
  }
  return defaultHeader;
}




function isPlaceholderResultValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '') return true;
  // Test-driver placeholders should not count as published race results.
  if (trimmed === '{{TD}}') return true;
  return false;
}

export function isPlaceholder(wikitext: string): boolean {
  const lines = wikitext.split('\n');
  for (const line of lines) {
    const match = line.match(/^\|([^=]+)=\s*(.*)/);
    if (match && match[1].trim() !== '#default') {
      if (!isPlaceholderResultValue(match[2])) {
        return false;
      }
    }
  }
  return true;
}

/**
 * After Entry List test-driver sync, append missing `|Name = {{TD}}` rows to
 * Template:Career Results/{year} {raceName} (idempotent).
 */
async function syncCareerResultsTestDrivers(opts: {
  year: number;
  raceName: string;
  testDrivers: TestDriverEntry[];
  domain: string;
  apiEndpoint: string | undefined;
  proxySecret: string | undefined;
  kvState: any;
  getSession: () => Promise<any>;
}): Promise<boolean> {
  const { year, raceName, testDrivers, domain, apiEndpoint, proxySecret, kvState, getSession } = opts;
  if (testDrivers.length === 0 || isWeakTestDriverList(testDrivers)) {
    return false;
  }

  const gpTitle = `Template:Career Results/${year} ${raceName}`;
  let gpWikitext = '';
  try {
    const pageInfo = await getPageContent(domain, gpTitle, undefined, apiEndpoint, proxySecret, kvState);
    if (!pageInfo.exists) {
      console.log(`  Career Results template ${gpTitle} does not exist yet; skipping test-driver TD sync.`);
      return false;
    }
    gpWikitext = pageInfo.content;
  } catch (e: any) {
    console.error(`  Error fetching Career Results template for TD sync: ${e.message}`);
    return false;
  }

  const { updatedWikitext, changed } = addTestDriversToCareerResults(gpWikitext, testDrivers);
  if (!changed) {
    console.log(`  Career Results template already includes test drivers (${testDrivers.map(td => td.name).join(', ')}).`);
    return false;
  }

  const currentSession = await getSession();
  await editPage(
    domain,
    currentSession,
    gpTitle,
    updatedWikitext,
    "Automated test driver update for Career Results",
    apiEndpoint
  );
  console.log(
    `  Updated Career Results template with test drivers: ${testDrivers.map(td => td.name).join(', ')}.`
  );
  return true;
}

async function checkAndSendDailySummary(env: any): Promise<void> {
  const kv = env.F1_WIKI_STATE;
  const resendApiKey = env.RESEND_API_KEY;
  if (!kv || !resendApiKey) return;

  // Get current date/time in America/Los_Angeles timezone (Pacific Time)
  const pacificDateStr = getPacificDateString();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    hour12: false
  });
  const hourStr = formatter.formatToParts(new Date()).find(p => p.type === 'hour')?.value || '0';
  const pacificHour = parseInt(hourStr, 10);

  // We want to send the summary at 6 AM Pacific Time or later, if not sent today yet
  if (pacificHour >= 6) {
    const lastSentKey = 'last_summary_email_sent_date';
    const lastSentDate = await kv.get(lastSentKey);

    if (lastSentDate !== pacificDateStr) {
      console.log(`Sending daily API call summary for ${pacificDateStr} Pacific Time...`);
      
      const logsKey = 'proxy_daily_logs';
      const rawLogs = await kv.get(logsKey);
      const logs = rawLogs ? JSON.parse(rawLogs) : [];

      const totalCalls = logs.length;
      const succeededCalls = logs.filter((l: any) => l.success).length;
      const failedCalls = totalCalls - succeededCalls;
      const failedLogs = logs.filter((l: any) => !l.success);
      const kvPutCount = await getDailyKvPutCount(kv, pacificDateStr);
      const kvPutPercent = Math.min(
        100,
        Math.round((kvPutCount / KV_FREE_TIER_DAILY_WRITE_LIMIT) * 100)
      );
      const kvUsageColor = kvPutPercent >= 80 ? '#dc2626' : kvPutPercent >= 50 ? '#d97706' : '#059669';

      let failedSection = '';
      if (failedLogs.length > 0) {
        failedSection = `
          <h3 style="margin: 24px 0 12px 0; color: #dc2626; font-size: 16px; font-weight: 600;">Failure Log & Reasons</h3>
          <div style="border: 1px solid #fee2e2; border-radius: 8px; overflow: hidden; margin-bottom: 8px;">
            <table border="0" cellpadding="12" cellspacing="0" width="100%" style="font-size: 13px; text-align: left; border-collapse: collapse; width: 100%;">
              <thead>
                <tr style="background-color: #fef2f2; border-bottom: 1px solid #fee2e2;">
                  <th style="color: #991b1b; font-weight: 600; width: 25%; padding: 12px;">Action</th>
                  <th style="color: #991b1b; font-weight: 600; width: 15%; padding: 12px;">Method</th>
                  <th style="color: #991b1b; font-weight: 600; width: 60%; padding: 12px;">Reason for Failure</th>
                </tr>
              </thead>
              <tbody>
                ${failedLogs.map((l: any, idx: number) => `
                  <tr style="border-bottom: ${idx === failedLogs.length - 1 ? 'none' : '1px solid #fee2e2'};">
                    <td style="color: #1f2937; font-weight: 500; padding: 12px;">${l.action}</td>
                    <td style="color: #4b5563; padding: 12px;"><code style="font-family: monospace; background-color: #f3f4f6; padding: 2px 4px; border-radius: 4px;">${l.method}</code></td>
                    <td style="color: #b91c1c; word-break: break-all; padding: 12px;">${l.errorReason || 'Unknown error'}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `;
      } else {
        failedSection = `
          <div style="padding: 16px; background-color: #ecfdf5; border: 1px solid #d1fae5; border-radius: 8px; text-align: center; color: #065f46; font-size: 14px; font-weight: 500; margin-top: 16px;">
            ✓ All API calls completed successfully. No failures encountered.
          </div>
        `;
      }

      const rawFlagWarnings = await kv.get('missing_test_driver_flags');
      const flagWarnings: string[] = rawFlagWarnings ? JSON.parse(rawFlagWarnings) : [];
      let flagWarningSection = '';
      if (flagWarnings.length > 0) {
        flagWarningSection = `
          <h3 style="margin: 24px 0 12px 0; color: #d97706; font-size: 16px; font-weight: 600;">Warnings (Unknown Test Driver Flags)</h3>
          <ul style="margin: 0; padding-left: 20px; color: #92400e; font-size: 13px;">
            ${flagWarnings.map(w => `<li style="margin-bottom: 6px;">${w}</li>`).join('')}
          </ul>
        `;
      }

      const rawCrawlerWarnings = await kv.get('f1_crawler_failures');
      const crawlerWarnings: string[] = rawCrawlerWarnings ? JSON.parse(rawCrawlerWarnings) : [];
      let crawlerWarningSection = '';
      if (crawlerWarnings.length > 0) {
        crawlerWarningSection = `
          <h3 style="margin: 24px 0 12px 0; color: #d97706; font-size: 16px; font-weight: 600;">Warnings (F1.com Crawler Failures)</h3>
          <ul style="margin: 0; padding-left: 20px; color: #92400e; font-size: 13px;">
            ${crawlerWarnings.map(w => `<li style="margin-bottom: 6px;">${w}</li>`).join('')}
          </ul>
        `;
      }

      const emailHtml = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <title>F1 Wiki Bot Daily Summary</title>
        </head>
        <body style="margin: 0; padding: 20px 0; background-color: #f6f8fa; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
          <table align="center" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.05); border: 1px solid #e1e4e8;">
            <!-- Header -->
            <tr>
              <td style="padding: 32px 24px; background: linear-gradient(135deg, #1f2937 0%, #111827 100%); text-align: center;">
                <h1 style="margin: 0; color: #ffffff; font-size: 22px; font-weight: 700; letter-spacing: -0.5px;">F1 Wiki Bot</h1>
                <p style="margin: 4px 0 0 0; color: #9ca3af; font-size: 14px;">Daily API Call Summary</p>
              </td>
            </tr>
            <!-- Content -->
            <tr>
              <td style="padding: 32px 24px;">
                <p style="margin: 0 0 20px 0; color: #4b5563; font-size: 14px; text-align: right;"><strong>Date:</strong> ${pacificDateStr} (Pacific Time)</p>
                
                <h2 style="margin: 0 0 16px 0; color: #1f2937; font-size: 18px; font-weight: 600; border-bottom: 1px solid #e5e7eb; padding-bottom: 8px;">Executive Summary</h2>
                
                <!-- Stats Grid -->
                <table border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 24px; width: 100%;">
                  <tr>
                    <td width="30%" style="padding: 16px; background-color: #f3f4f6; border-radius: 8px; text-align: center; border: 1px solid #e5e7eb;">
                      <div style="color: #4b5563; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Attempted</div>
                      <div style="color: #1f2937; font-size: 28px; font-weight: 700; margin-top: 4px;">${totalCalls}</div>
                    </td>
                    <td width="5%"></td>
                    <td width="30%" style="padding: 16px; background-color: #ecfdf5; border-radius: 8px; text-align: center; border: 1px solid #d1fae5;">
                      <div style="color: #065f46; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Succeeded</div>
                      <div style="color: #059669; font-size: 28px; font-weight: 700; margin-top: 4px;">${succeededCalls}</div>
                    </td>
                    <td width="5%"></td>
                    <td width="30%" style="padding: 16px; background-color: ${failedCalls > 0 ? '#fef2f2' : '#f9fafb'}; border-radius: 8px; text-align: center; border: 1px solid ${failedCalls > 0 ? '#fee2e2' : '#f3f4f6'};">
                      <div style="color: ${failedCalls > 0 ? '#991b1b' : '#9ca3af'}; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Failed</div>
                      <div style="color: ${failedCalls > 0 ? '#dc2626' : '#9ca3af'}; font-size: 28px; font-weight: 700; margin-top: 4px;">${failedCalls}</div>
                    </td>
                  </tr>
                </table>

                <h2 style="margin: 24px 0 12px 0; color: #1f2937; font-size: 18px; font-weight: 600; border-bottom: 1px solid #e5e7eb; padding-bottom: 8px;">KV Usage</h2>
                <table border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 24px; width: 100%;">
                  <tr>
                    <td style="padding: 16px; background-color: #f3f4f6; border-radius: 8px; text-align: center; border: 1px solid #e5e7eb;">
                      <div style="color: #4b5563; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">KV Writes Today</div>
                      <div style="color: ${kvUsageColor}; font-size: 28px; font-weight: 700; margin-top: 4px;">${kvPutCount}</div>
                      <div style="color: #6b7280; font-size: 12px; margin-top: 4px;">${kvPutPercent}% of ${KV_FREE_TIER_DAILY_WRITE_LIMIT} free-tier daily limit</div>
                    </td>
                  </tr>
                </table>

                <!-- Details Section -->
                ${failedSection}
                ${flagWarningSection}
                ${crawlerWarningSection}
              </td>
            </tr>
            <!-- Footer -->
            <tr>
              <td style="padding: 24px; background-color: #f9fafb; border-top: 1px solid #e5e7eb; text-align: center;">
                <p style="margin: 0; color: #9ca3af; font-size: 11px;">This is an automated report generated by the F1 Fandom Cloudflare Worker.</p>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `;

      // Send the email via Resend API
      const mailRes = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${resendApiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: "F1 Wiki Bot <onboarding@resend.dev>",
          to: "f1@christran.io",
          subject: `F1 Bot Daily API Summary - ${pacificDateStr}`,
          html: emailHtml
        })
      });

      if (mailRes.ok) {
        console.log("Daily summary email sent successfully!");
        await trackedKvPut(kv, lastSentKey, pacificDateStr);
        await kv.delete(logsKey);
        await kv.delete('missing_test_driver_flags');
        await kv.delete('f1_crawler_failures');
        console.log("Cleared API call logs and warning keys in KV.");
      } else {
        console.error(`Failed to send daily summary email: ${mailRes.status} ${await mailRes.text()}`);
      }
    }
  }
}

const ACTIVE_SEASON = 2026;

export type LatestDataValues = {
  number: number;
  gp: string;
  gpnumber: number;
};

/** Parse Template:Latest_Data switch values from page wikitext. */
export function parseLatestDataTemplate(wikitext: string): LatestDataValues | null {
  const numberMatch = wikitext.match(/\|number\s*=\s*(\d+)/i);
  const gpMatch = wikitext.match(/\|gp\s*=\s*(\[\[[^\]]+\]\])/i);
  const gpnumberMatch = wikitext.match(/\|gpnumber\s*=\s*(\d+)/i);
  if (!numberMatch || !gpMatch || !gpnumberMatch) {
    return null;
  }
  return {
    number: parseInt(numberMatch[1], 10),
    gp: gpMatch[1].trim(),
    gpnumber: parseInt(gpnumberMatch[1], 10),
  };
}

/** Build Template:Latest_Data wikitext, preserving the documentation noinclude. */
export function generateLatestDataWikitext(values: LatestDataValues): string {
  return (
    `{{#switch:{{{1}}}` +
    `|number = ${values.number}` +
    `|gp = ${values.gp}` +
    `|gpnumber = ${values.gpnumber}` +
    `}}<noinclude>{{Documentation}}</noinclude>`
  );
}

/**
 * Compute the next Latest_Data values after a completed GP.
 * gpnumber increments by 1 per completed grand prix round (by round delta within a season).
 */
export function computeNextLatestDataValues(
  current: LatestDataValues | null,
  year: number,
  round: number,
  raceName: string
): LatestDataValues {
  const gp = `[[${year} ${raceName}]]`;
  if (!current) {
    throw new Error(
      'Cannot compute gpnumber without an existing Template:Latest_Data baseline (number/gp/gpnumber).'
    );
  }

  const currentGpYearMatch = current.gp.match(/\[\[(\d{4})\s+/);
  const currentGpYear = currentGpYearMatch ? parseInt(currentGpYearMatch[1], 10) : NaN;

  if (current.gp === gp && current.number === round) {
    return { ...current, gp };
  }

  let increment = 1;
  if (!Number.isNaN(currentGpYear) && currentGpYear === year && round > current.number) {
    increment = round - current.number;
  } else if (!Number.isNaN(currentGpYear) && currentGpYear === year && round < current.number) {
    // Do not rewind historical GP count when a stale/older round is requested.
    return current;
  }

  return {
    number: round,
    gp,
    gpnumber: current.gpnumber + increment,
  };
}

/**
 * Update Template:Latest_Data after the latest completed GP has published race results.
 * number = season round, gp = wiki link to that GP, gpnumber = historical GP count (+1 per round).
 */
async function syncLatestDataTemplate(
  env: any,
  getSession: () => Promise<any>,
  schedule: ScheduleRace[],
  apiCtx?: F1ApiContext
): Promise<void> {
  const domain = env.DEFAULT_WIKI_DOMAIN || 'f1.fandom.com';
  const apiEndpoint = env.WIKI_API_ENDPOINT;
  const proxySecret = env.PROXY_SECRET;
  const year = ACTIVE_SEASON;
  const pageTitle = 'Template:Latest_Data';

  console.log('Starting Latest_Data template sync...');

  const latestRound = apiCtx?.latestConcludedRound ?? getLatestConcludedRound(schedule);
  if (latestRound <= 0) {
    console.log('No concluded GP rounds yet this season. Skipping Latest_Data sync.');
    return;
  }

  const kvKey = latestDataKey(latestRound);
  if (await isKvSynced(env.F1_WIKI_STATE, kvKey)) {
    console.log(`Latest_Data already synced for round ${latestRound} (KV). Skipping.`);
    return;
  }

  const race = schedule.find((r) => parseInt(r.round, 10) === latestRound);
  if (!race) {
    console.warn(`Could not find schedule entry for round ${latestRound}. Skipping Latest_Data sync.`);
    return;
  }

  let gpResults: any[] = [];
  try {
    gpResults = await getRaceResult(year, latestRound, false, apiCtx);
  } catch (e: any) {
    console.warn(`Failed to fetch GP results for Latest_Data (round ${latestRound}): ${e.message}`);
    return;
  }

  if (!gpResults || gpResults.length === 0) {
    console.log(
      `Round ${latestRound} (${race.raceName}) has concluded by time but race results are not published yet. Skipping Latest_Data sync.`
    );
    return;
  }

  console.log(`Latest completed GP with published results: round ${latestRound} (${race.raceName}).`);

  const pageInfo = await getPageContent(
    domain,
    pageTitle,
    undefined,
    apiEndpoint,
    proxySecret,
    env.F1_WIKI_STATE
  );

  const current = pageInfo.exists ? parseLatestDataTemplate(pageInfo.content) : null;
  if (pageInfo.exists && !current) {
    console.error(`Could not parse ${pageTitle} contents. Skipping edit to avoid corrupting the page.`);
    return;
  }

  let next: LatestDataValues;
  try {
    next = computeNextLatestDataValues(current, year, latestRound, race.raceName);
  } catch (e: any) {
    console.error(`Latest_Data compute failed: ${e.message}`);
    return;
  }

  // If parse succeeded but compute chose not to advance (stale older round), treat as synced only when matching.
  const expected = generateLatestDataWikitext(next);
  if (pageInfo.exists && pageInfo.content.trim() === expected.trim()) {
    console.log(`${pageTitle} is already up to date for round ${latestRound}.`);
    await markKvSynced(env.F1_WIKI_STATE, kvKey);
    return;
  }

  if (
    current &&
    current.number === next.number &&
    current.gp === next.gp &&
    current.gpnumber === next.gpnumber
  ) {
    console.log(`${pageTitle} values already match round ${latestRound}.`);
    await markKvSynced(env.F1_WIKI_STATE, kvKey);
    return;
  }

  console.log(`Updating ${pageTitle}:`, next);
  const session = await getSession();
  await editPage(
    domain,
    session,
    pageTitle,
    expected,
    `Automated Latest_Data update after ${year} ${race.raceName} (round ${latestRound})`,
    apiEndpoint
  );
  await markKvSynced(env.F1_WIKI_STATE, kvKey);
  console.log(`Successfully updated ${pageTitle}!`);
}

async function syncLatestNewsEvents(
  env: any,
  getSession: () => Promise<any>,
  currentSchedule: ScheduleRace[],
  apiCtx?: F1ApiContext
): Promise<void> {
  const domain = env.DEFAULT_WIKI_DOMAIN || "f1.fandom.com";
  const apiEndpoint = env.WIKI_API_ENDPOINT;
  const proxySecret = env.PROXY_SECRET;

  console.log("Starting latest news events sync...");

  try {
    const seasonYear = ACTIVE_SEASON;
    console.log(`Fetching schedules for ${seasonYear - 1} and ${seasonYear + 1} (reusing ${seasonYear} from earlier fetch)...`);

    if (!currentSchedule || currentSchedule.length === 0) {
      console.error(`No ${seasonYear} schedule available. Skipping events sync to avoid stale data.`);
      return;
    }

    const [prevSchedule, nextSchedule] = await Promise.all([
      getSchedule(seasonYear - 1, apiCtx).catch((error) => {
        console.warn(`Failed to load ${seasonYear - 1} schedule (non-fatal):`, error);
        return [];
      }),
      getSchedule(seasonYear + 1, apiCtx).catch((error) => {
        console.warn(`Failed to load ${seasonYear + 1} schedule (non-fatal):`, error);
        return [];
      })
    ]);

    const mergedSchedule = [...prevSchedule, ...currentSchedule, ...nextSchedule];
    if (mergedSchedule.length === 0) {
      console.error("No races found in schedules. Skipping latest news events sync.");
      return;
    }

    const events: EventInfo[] = mergedSchedule.map(race => {
      const { startTime, endTime } = getRaceTimes(race);
      const year = race.season;
      const fullName = race.raceName;
      const name = race.raceName.replace(/\s+Grand\s+Prix/gi, "").trim();
      const startDateStr = getRaceStartDate(race);
      const endDateStr = race.date;

      return {
        year,
        name,
        fullName,
        dateRangeDesktop: formatDesktopDate(startDateStr, endDateStr),
        dateRangeMobile: formatMobileDate(startDateStr, endDateStr),
        startTime,
        endTime
      };
    });

    events.sort((a, b) => a.endTime.getTime() - b.endTime.getTime());

    const now = new Date();
    const pastEvents = events.filter(e => e.endTime < now);
    const ongoingEvents = events.filter(e => e.startTime <= now && now <= e.endTime);
    const futureEvents = events.filter(e => now < e.startTime);

    let previousEvent: EventInfo | null = null;
    let latestEvent: EventInfo | null = null;
    let nextEvent: EventInfo | null = null;

    if (ongoingEvents.length > 0) {
      latestEvent = ongoingEvents[0];
      previousEvent = pastEvents[pastEvents.length - 1] || null;
      nextEvent = futureEvents[0] || null;
    } else {
      latestEvent = pastEvents[pastEvents.length - 1] || null;
      previousEvent = pastEvents[pastEvents.length - 2] || null;
      nextEvent = futureEvents[0] || null;
    }

    const isLatestOngoing = ongoingEvents.length > 0;

    const hasConcludedCurrentSeasonRace = events.some(
      e => String(e.year) === String(seasonYear) && e.endTime < now
    );
    if (
      hasConcludedCurrentSeasonRace &&
      latestEvent &&
      Number(latestEvent.year) < seasonYear
    ) {
      console.error(
        `Sanity check failed: ${seasonYear} has concluded races but latest event resolved to ${latestEvent.year} ${latestEvent.fullName}. Skipping edit to avoid reverting to stale data.`
      );
      return;
    }

    console.log("Calculated events:", {
      previous: previousEvent ? `${previousEvent.year} ${previousEvent.fullName}` : 'None',
      latest: latestEvent ? `${latestEvent.year} ${latestEvent.fullName}` : 'None',
      next: nextEvent ? `${nextEvent.year} ${nextEvent.fullName}` : 'None',
      isLatestOngoing
    });

    const wikitext = generateLatestEventsWikitext(previousEvent, latestEvent, nextEvent, isLatestOngoing);
    const pageTitle = "Template:Latest_F1_News/Events";

    // Check if the current page content is identical
    console.log(`Checking current content of ${pageTitle}...`);
    const pageInfo = await getPageContent(domain, pageTitle, undefined, apiEndpoint, proxySecret, env.F1_WIKI_STATE);

    if (pageInfo.exists && pageInfo.content.trim() === wikitext.trim()) {
      console.log(`${pageTitle} is already up to date. Skipping edit.`);
      await markKvSynced(env.F1_WIKI_STATE, latestNewsEventsKey());
      return;
    }

    console.log(`Content differs or page does not exist. Updating ${pageTitle}...`);
    const session = await getSession();
    await editPage(domain, session, pageTitle, wikitext, "Automated update of previous, latest, and next events", apiEndpoint);
    await markKvSynced(env.F1_WIKI_STATE, latestNewsEventsKey());
    console.log(`Successfully updated ${pageTitle}!`);
  } catch (e: any) {
    console.error("Failed to sync latest news events:", e.message);
  }
}

function getRaceStartDate(race: any): string {
  if (race.FirstPractice && race.FirstPractice.date) {
    return race.FirstPractice.date;
  }
  // Fallback: 2 days before the race day
  const raceDate = new Date(race.date);
  raceDate.setUTCDate(raceDate.getUTCDate() - 2);
  const y = raceDate.getUTCFullYear();
  const m = String(raceDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(raceDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getRaceTimes(race: any): { startTime: Date; endTime: Date } {
  const startDateStr = getRaceStartDate(race);
  const startTimeStr = race.FirstPractice?.time || "00:00:00Z";
  const startTime = new Date(`${startDateStr}T${startTimeStr}`);
  const endTime = new Date(`${race.date}T23:59:59Z`);
  return { startTime, endTime };
}

async function loadCachedTestDrivers(kv: any, round: number): Promise<TestDriverEntry[]> {
  if (!kv) return [];
  try {
    const raw = await kv.get(testDriversCacheKey(round));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TestDriverEntry[]) : [];
  } catch {
    return [];
  }
}

async function saveCachedTestDrivers(
  kv: any,
  round: number,
  testDrivers: TestDriverEntry[]
): Promise<void> {
  if (!kv || testDrivers.length === 0 || isWeakTestDriverList(testDrivers)) return;
  await trackedKvPut(kv, testDriversCacheKey(round), JSON.stringify(testDrivers));
}

/** Prefer the richer of two test-driver lists (number/team/flag completeness). */
function mergeTestDriverCaches(
  primary: TestDriverEntry[],
  secondary: TestDriverEntry[]
): TestDriverEntry[] {
  const map = new Map<string, TestDriverEntry>();
  const consider = (td: TestDriverEntry) => {
    const canonicalName = canonicalizeTestDriverWikiName(td.name);
    const key = canonicalName.toLowerCase().replace(/[\s'-]/g, '');
    const normalized = { ...td, name: canonicalName };
    const prev = map.get(key);
    if (!prev || testDriverEntryCompleteness(normalized) > testDriverEntryCompleteness(prev)) {
      map.set(key, normalized);
    }
  };
  secondary.forEach(consider);
  primary.forEach(consider);
  return Array.from(map.values()).sort(
    (a, b) => parseInt(a.number || '999', 10) - parseInt(b.number || '999', 10)
  );
}

async function syncCareerStandingsTemplates(
  env: any,
  getSession: () => Promise<any>,
  apiCtx?: F1ApiContext,
  options?: {
    /** Prefer round-specific Jolpica standings (same source as Championship Standings). */
    expectedRound?: number;
    driverStandings?: any[];
    constructorStandings?: any[];
    teamDriversRegistry?: TeamDriversRegistry | null;
  }
): Promise<void> {
  const domain = env.DEFAULT_WIKI_DOMAIN || "f1.fandom.com";
  const apiEndpoint = env.WIKI_API_ENDPOINT;
  const proxySecret = env.PROXY_SECRET;
  const expectedRound = options?.expectedRound;

  console.log(
    expectedRound
      ? `Starting Career Results standings templates sync for round ${expectedRound}...`
      : "Starting Career Results standings templates sync..."
  );

  try {
    const year = 2026;

    let driverStandings = options?.driverStandings ?? [];
    let constructorStandings = options?.constructorStandings ?? [];
    let driverFromRound = options?.driverStandings !== undefined && driverStandings.length > 0;
    let constructorFromRound =
      options?.constructorStandings !== undefined && constructorStandings.length > 0;

    // Round-specific standings match Championship Standings on the GP page. Season-level
    // payloads can lag and caused Team_Position/2026 to flip every hourly cron when mixed
    // with round-specific data from race-result processing.
    if (expectedRound) {
      if (!driverFromRound) {
        console.log(`Fetching round ${expectedRound} driver standings from Jolpi API...`);
        driverStandings = await getDriverStandings(year, expectedRound, apiCtx).catch((e: any) => {
          console.warn(`Driver standings fetch failed for round ${expectedRound}: ${e.message}`);
          return [] as any[];
        });
        driverFromRound = driverStandings.length > 0;
      }
      if (!constructorFromRound) {
        console.log(`Fetching round ${expectedRound} constructor standings from Jolpi API...`);
        constructorStandings = await getConstructorStandings(year, expectedRound, apiCtx).catch(
          (e: any) => {
            console.warn(
              `Constructor standings fetch failed for round ${expectedRound}: ${e.message}`
            );
            return [] as any[];
          }
        );
        constructorFromRound = constructorStandings.length > 0;
      }
    } else if (driverStandings.length === 0 || constructorStandings.length === 0) {
      console.log("Fetching season standings from Jolpi API...");
      const [seasonDrivers, seasonConstructors] = await Promise.all([
        driverStandings.length > 0
          ? Promise.resolve(driverStandings)
          : getDriverStandings(year, undefined, apiCtx).catch((e: any) => {
              console.warn(`Season driver standings fetch failed: ${e.message}`);
              return [] as any[];
            }),
        constructorStandings.length > 0
          ? Promise.resolve(constructorStandings)
          : getConstructorStandings(year, undefined, apiCtx).catch((e: any) => {
              console.warn(`Season constructor standings fetch failed: ${e.message}`);
              return [] as any[];
            }),
      ]);
      if (driverStandings.length === 0) driverStandings = seasonDrivers;
      if (constructorStandings.length === 0) constructorStandings = seasonConstructors;
    }

    if (!expectedRound && driverStandings.length === 0 && constructorStandings.length === 0) {
      console.warn("Standings are empty. Skipping Career Results templates sync.");
      return;
    }

    const syncDriverStandings = expectedRound ? driverFromRound : driverStandings.length > 0;
    const syncConstructorStandings = expectedRound
      ? constructorFromRound
      : constructorStandings.length > 0;

    if (expectedRound && !driverFromRound) {
      console.warn(
        `Driver standings empty for round ${expectedRound}; skipping Points/Position (will retry next cron).`
      );
    }
    if (expectedRound && !constructorFromRound) {
      console.warn(
        `Constructor standings empty for round ${expectedRound}; skipping Team_Position (will retry next cron).`
      );
    }

    if (!syncDriverStandings && !syncConstructorStandings) {
      console.warn("No round-specific standings available. Skipping Career Results templates sync.");
      return;
    }

    let seasonRaceResults: any[] = [];
    if (expectedRound && options?.teamDriversRegistry) {
      console.log(`Fetching race results rounds 1–${expectedRound} for stint points split...`);
      for (let r = 1; r <= expectedRound; r++) {
        const roundResults = await getRaceResult(year, r, false, apiCtx).catch(() => []);
        seasonRaceResults.push(...roundResults);
      }
    }

    const syncStandingsPage = async (
      pageTitle: string,
      pageKey: CareerStandingsPage,
      wikitext: string,
      summary: string
    ) => {
      console.log(`Checking current content of ${pageTitle}...`);
      const page = await getPageContent(domain, pageTitle, undefined, apiEndpoint, proxySecret, env.F1_WIKI_STATE);
      const kvKey = careerStandingsKey(pageKey);
      if (page.exists && page.content.trim() === wikitext.trim()) {
        console.log(`${pageTitle} is already up to date.`);
        await markKvSynced(env.F1_WIKI_STATE, kvKey);
        return;
      }
      if (await isKvSynced(env.F1_WIKI_STATE, kvKey)) {
        console.log(`${pageTitle} KV flag set but content differs; re-syncing.`);
      }
      console.log(`Content differs or page does not exist. Updating ${pageTitle}...`);
      const session = await getSession();
      await editPage(domain, session, pageTitle, wikitext, summary, apiEndpoint);
      await markKvSynced(env.F1_WIKI_STATE, kvKey);
      console.log(`Successfully updated ${pageTitle}!`);
    };

    const syncPointsPage = async () => {
      const pageTitle = 'Template:Career_Results/Points/2026';
      const pageKey: CareerStandingsPage = 'points';
      const pointsRows = buildCareerPointsRows(
        driverStandings,
        options?.teamDriversRegistry ?? null,
        seasonRaceResults
      );
      const page = await getPageContent(
        domain,
        pageTitle,
        undefined,
        apiEndpoint,
        proxySecret,
        env.F1_WIKI_STATE
      );
      const { wikitext, changed } = mergeCareerPointsWikitext(
        page.content || '',
        pointsRows,
        driverStandings.map((s: any) => {
          const d = s.Driver;
          const customMap: Record<string, string> = {
            sainz: 'Carlos Sainz, Jr.',
            bottas: 'Valtteri Bottas',
          };
          if (customMap[d.driverId]) return customMap[d.driverId];
          return `${d.givenName} ${d.familyName}`;
        })
      );
      const kvKey = careerStandingsKey(pageKey);
      if (page.exists && !changed) {
        console.log(`${pageTitle} is already up to date (stint merge).`);
        await markKvSynced(env.F1_WIKI_STATE, kvKey);
        return;
      }
      console.log(`Updating ${pageTitle} with stint-aware points merge...`);
      const session = await getSession();
      await editPage(
        domain,
        session,
        pageTitle,
        wikitext,
        'Automated update of driver career points template (stint-aware)',
        apiEndpoint
      );
      await markKvSynced(env.F1_WIKI_STATE, kvKey);
      console.log(`Successfully updated ${pageTitle}!`);
    };

    const standingsPromises: Promise<void>[] = [];

    if (syncDriverStandings) {
      standingsPromises.push(syncPointsPage());
      standingsPromises.push(
        syncStandingsPage(
          "Template:Career_Results/Position/2026",
          'position',
          generateCareerPositionWikitext(driverStandings),
          "Automated update of driver career positions template"
        )
      );
    }

    if (syncConstructorStandings) {
      standingsPromises.push(
        syncStandingsPage(
          "Template:Career_Results/Team_Position/2026",
          'team_position',
          generateCareerTeamPositionWikitext(constructorStandings),
          "Automated update of constructor career positions template"
        )
      );
    }

    await Promise.all(standingsPromises);

    if (expectedRound && driverFromRound && constructorFromRound && env.F1_WIKI_STATE) {
      await trackedKvPut(env.F1_WIKI_STATE, careerStandingsRoundKey(), String(expectedRound));
    }

  } catch (e: any) {
    console.error("Failed to sync Career Results standings templates:", e.message);
  }
}

async function syncSingleStatsTemplate(
  env: any,
  domain: string,
  apiEndpoint: string | undefined,
  proxySecret: string | undefined,
  getSession: () => Promise<any>,
  round: number,
  temp: string,
  cumulativeStats: Record<string, any>,
  raceName: string,
  winnerCode: string
): Promise<boolean> {
  const pageTitle = `Template:Stats/${temp}`;
  const templateKvKey = statsTemplateKey(round, temp);

  const pageInfo = await getPageContent(domain, pageTitle, undefined, apiEndpoint, proxySecret, env.F1_WIKI_STATE).catch(
    () => ({ exists: false, content: '' })
  );

  if (!pageInfo.exists) {
    console.warn(`Template ${pageTitle} does not exist. Skipping.`);
    return false;
  }

  const prepared = prepareStatsTemplateUpdate(
    temp,
    pageInfo.content,
    cumulativeStats,
    raceName ? { year: 2026, raceName, winnerCode } : undefined
  );

  if (pageInfo.content.trim() === prepared.wikitext.trim()) {
    console.log(`${pageTitle} already matches expected content.`);
    await markKvSynced(env.F1_WIKI_STATE, templateKvKey);
    return true;
  }

  if (await isKvSynced(env.F1_WIKI_STATE, templateKvKey)) {
    console.log(`${pageTitle} KV flag set but content differs; re-syncing.`);
  }

  try {
    console.log(`Updating ${pageTitle} on Fandom...`);
    const session = await getSession();
    await editPage(
      domain,
      session,
      pageTitle,
      prepared.wikitext,
      `Automated stats update up to 2026 Round ${round} (${raceName || `Round ${round}`})`,
      apiEndpoint
    );
    console.log(`Successfully updated ${pageTitle}!`);
    await markKvSynced(env.F1_WIKI_STATE, templateKvKey);
    return true;
  } catch (err: any) {
    console.error(`Failed to update ${pageTitle}: ${err.message}`);
    return false;
  }
}

async function syncStatsTemplates(
  env: any,
  getSession: () => Promise<any>,
  round: number,
  isSprintWeekend: boolean,
  isFinalRound: boolean,
  apiCtx?: F1ApiContext,
  schedule?: ScheduleRace[],
  prefetchedGpResults?: any[]
): Promise<void> {
  if (!isStatsSyncEnabled(env)) {
    return;
  }

  const domain = env.DEFAULT_WIKI_DOMAIN || "f1.fandom.com";
  const apiEndpoint = env.WIKI_API_ENDPOINT;
  const proxySecret = env.PROXY_SECRET;

  console.log(`Starting scheduled Stats Templates sync for round ${round}...`);

  try {
    const cumulativeStats = await get2026CumulativeStats(env, round, false, apiCtx, schedule);

    const seasonSchedule = schedule ?? await getSchedule(2026, apiCtx);
    const race = seasonSchedule.find(r => parseInt(r.round, 10) === round);
    const raceName = race ? race.raceName : '';

    let winnerCode = 'VER';

    try {
      const results = prefetchedGpResults ?? await getRaceResult(2026, round, false, apiCtx);
      if (results.length > 0 && results[0].driver?.code) {
        winnerCode = results[0].driver.code;
      }
    } catch (e) {
      // ignore
    }

    // Base templates list (that always get checked/updated after a GP concludes)
    const templates = [
      "Distance", "DistanceLed", "Entries", "FastestLaps", "FrontRows",
      "Laps", "LapsLed", "Podiums", "Points", "Poles", "RacesLed", "Starts", "Wins",
      "Doubles", "HatTricks", "Grand Chelems",
    ];

    // Sprint templates (only checked if it's a Sprint weekend)
    if (isSprintWeekend) {
      templates.push("SprintFastestLaps", "SprintPodiums", "SprintPoles", "SprintWins");
    }

    // Championships template (only checked at the final round of the season)
    if (isFinalRound) {
      templates.push("Championships");
    }

    let session: any = null;
    const getSessionLocal = async () => {
      if (!session) {
        session = await getSession();
      }
      return session;
    };

    const tasks = templates.map((temp) => () =>
      syncSingleStatsTemplate(
        env,
        domain,
        apiEndpoint,
        proxySecret,
        getSessionLocal,
        round,
        temp,
        cumulativeStats,
        raceName,
        winnerCode
      )
    );

    await runInPool(tasks, 7);
  } catch (e: any) {
    console.error(`Scheduled stats templates sync failed: ${e.message}`);
  }
}

async function runInPool<T>(
  tasks: (() => Promise<T>)[],
  concurrencyLimit: number
): Promise<T[]> {
  const results: T[] = [];
  let index = 0;
  async function worker(): Promise<void> {
    while (index < tasks.length) {
      const currentIndex = index++;
      results[currentIndex] = await tasks[currentIndex]();
    }
  }
  const workers = Array(Math.min(concurrencyLimit, tasks.length))
    .fill(null)
    .map(() => worker());
  await Promise.all(workers);
  return results;
}

