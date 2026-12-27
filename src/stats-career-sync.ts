import {
  F1ApiContext,
  getConstructorStandings,
  getDriverStandings,
  getRaceResult,
  getSchedule,
  ScheduleRace,
} from './f1-api';
import {
  addTestDriversToCareerResults,
  canonicalizeTestDriverWikiName,
  generateCareerPositionWikitext,
  generateCareerTeamPositionWikitext,
  isWeakTestDriverList,
  testDriverEntryCompleteness,
} from './wikitext-generator';
import type { TestDriverEntry } from './wikitext-generator';
import { editPage, getPageContent } from './wiki';
import { get2026CumulativeStats, prepareStatsTemplateUpdate } from './stats';
import { TeamDriversRegistry } from './team-drivers-registry';
import { buildCareerPointsRows, mergeCareerPointsWikitext } from './career-results-stint';
import {
  CareerStandingsPage,
  careerStandingsKey,
  careerStandingsRoundKey,
  isKvSynced,
  isStatsSyncEnabled,
  markKvSynced,
  statsTemplateKey,
  testDriversCacheKey,
} from './sync-kv';
import { trackedKvPut } from './kv-ops';

export async function loadCachedTestDrivers(kv: any, round: number): Promise<TestDriverEntry[]> {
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

function canCacheTestDrivers(kv: any, testDrivers: TestDriverEntry[]): boolean {
  return Boolean(kv) && testDrivers.length > 0 && !isWeakTestDriverList(testDrivers);
}

export async function saveCachedTestDrivers(
  kv: any,
  round: number,
  testDrivers: TestDriverEntry[],
): Promise<void> {
  if (!canCacheTestDrivers(kv, testDrivers)) return;
  await trackedKvPut(kv, testDriversCacheKey(round), JSON.stringify(testDrivers));
}

export function mergeTestDriverCaches(
  primary: TestDriverEntry[],
  secondary: TestDriverEntry[],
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
    (a, b) => parseInt(a.number || '999', 10) - parseInt(b.number || '999', 10),
  );
}

export interface CareerResultsTdSyncOptions {
  year: number;
  raceName: string;
  testDrivers: TestDriverEntry[];
  domain: string;
  apiEndpoint: string | undefined;
  proxySecret: string | undefined;
  kvState: any;
  getSession: () => Promise<any>;
}

export async function syncCareerResultsTestDrivers(
  opts: CareerResultsTdSyncOptions,
): Promise<boolean> {
  if (opts.testDrivers.length === 0 || isWeakTestDriverList(opts.testDrivers)) return false;

  const gpTitle = `Template:Career Results/${opts.year} ${opts.raceName}`;
  let gpWikitext = '';
  try {
    const pageInfo = await getPageContent(
      opts.domain,
      gpTitle,
      undefined,
      opts.apiEndpoint,
      opts.proxySecret,
      opts.kvState,
    );
    if (!pageInfo.exists) {
      console.log(
        `  Career Results template ${gpTitle} does not exist yet; skipping test-driver TD sync.`,
      );
      return false;
    }
    gpWikitext = pageInfo.content;
  } catch (e: any) {
    console.error(`  Error fetching Career Results template for TD sync: ${e.message}`);
    return false;
  }

  const { updatedWikitext, changed } = addTestDriversToCareerResults(gpWikitext, opts.testDrivers);
  if (!changed) {
    console.log(
      `  Career Results template already includes test drivers (${opts.testDrivers.map((td) => td.name).join(', ')}).`,
    );
    return false;
  }

  const session = await opts.getSession();
  await editPage(
    opts.domain,
    session,
    gpTitle,
    updatedWikitext,
    'Automated test driver update for Career Results',
    opts.apiEndpoint,
  );
  console.log(
    `  Updated Career Results template with test drivers: ${opts.testDrivers.map((td) => td.name).join(', ')}.`,
  );
  return true;
}

export interface CareerStandingsSyncOptions {
  expectedRound?: number;
  driverStandings?: any[];
  constructorStandings?: any[];
  teamDriversRegistry?: TeamDriversRegistry | null;
}

function driverStandingWikiName(driver: any): string {
  const custom: Record<string, string> = {
    sainz: 'Carlos Sainz, Jr.',
    bottas: 'Valtteri Bottas',
  };
  return custom[driver.driverId] || `${driver.givenName} ${driver.familyName}`;
}

async function fetchIfMissingStandings<T>(
  existing: T[],
  loader: () => Promise<T[]>,
): Promise<{ rows: T[]; loaded: boolean }> {
  if (existing.length > 0) return { rows: existing, loaded: true };
  const rows = await loader().catch(() => [] as T[]);
  return { rows, loaded: rows.length > 0 };
}

async function fetchStandingsForSync(
  year: number,
  apiCtx: F1ApiContext | undefined,
  options?: CareerStandingsSyncOptions,
): Promise<{
  driverStandings: any[];
  constructorStandings: any[];
  driverFromRound: boolean;
  constructorFromRound: boolean;
}> {
  const expectedRound = options?.expectedRound;
  const driver = await fetchIfMissingStandings(options?.driverStandings ?? [], () =>
    getDriverStandings(year, expectedRound, apiCtx),
  );
  const ctor = await fetchIfMissingStandings(options?.constructorStandings ?? [], () =>
    getConstructorStandings(year, expectedRound, apiCtx),
  );
  return {
    driverStandings: driver.rows,
    constructorStandings: ctor.rows,
    driverFromRound: Boolean(expectedRound) && driver.loaded,
    constructorFromRound: Boolean(expectedRound) && ctor.loaded,
  };
}

async function fetchSeasonRaceResults(
  year: number,
  expectedRound: number,
  apiCtx?: F1ApiContext,
): Promise<any[]> {
  const results: any[] = [];
  console.log(`Fetching race results rounds 1–${expectedRound} for stint points split...`);
  for (let r = 1; r <= expectedRound; r++) {
    const roundResults = await getRaceResult(year, r, false, apiCtx).catch(() => []);
    results.push(...roundResults);
  }
  return results;
}

interface StandingsPageEditArgs {
  env: any;
  domain: string;
  getSession: () => Promise<any>;
  pageTitle: string;
  pageKey: CareerStandingsPage;
  wikitext: string;
  summary: string;
}

async function syncSimpleStandingsPage(args: StandingsPageEditArgs): Promise<void> {
  const { env, domain, getSession, pageTitle, pageKey, wikitext, summary } = args;
  const page = await getPageContent(
    domain,
    pageTitle,
    undefined,
    env.WIKI_API_ENDPOINT,
    env.PROXY_SECRET,
    env.F1_WIKI_STATE,
  );
  const kvKey = careerStandingsKey(pageKey);
  if (page.exists && page.content.trim() === wikitext.trim()) {
    console.log(`${pageTitle} is already up to date.`);
    await markKvSynced(env.F1_WIKI_STATE, kvKey);
    return;
  }
  if (await isKvSynced(env.F1_WIKI_STATE, kvKey)) {
    console.log(`${pageTitle} KV flag set but content differs; re-syncing.`);
  }
  const session = await getSession();
  await editPage(domain, session, pageTitle, wikitext, summary, env.WIKI_API_ENDPOINT);
  await markKvSynced(env.F1_WIKI_STATE, kvKey);
  console.log(`Successfully updated ${pageTitle}!`);
}

async function syncCareerPointsPage(args: {
  env: any;
  domain: string;
  getSession: () => Promise<any>;
  driverStandings: any[];
  registry: TeamDriversRegistry | null;
  seasonRaceResults: any[];
}): Promise<void> {
  const pageTitle = 'Template:Career_Results/Points/2026';
  const pointsRows = buildCareerPointsRows(
    args.driverStandings,
    args.registry,
    args.seasonRaceResults,
  );
  const page = await getPageContent(
    args.domain,
    pageTitle,
    undefined,
    args.env.WIKI_API_ENDPOINT,
    args.env.PROXY_SECRET,
    args.env.F1_WIKI_STATE,
  );
  const { wikitext, changed } = mergeCareerPointsWikitext(
    page.content || '',
    pointsRows,
    args.driverStandings.map((s: any) => driverStandingWikiName(s.Driver)),
  );
  const kvKey = careerStandingsKey('points');
  if (page.exists && !changed) {
    console.log(`${pageTitle} is already up to date (stint merge).`);
    await markKvSynced(args.env.F1_WIKI_STATE, kvKey);
    return;
  }
  const session = await args.getSession();
  await editPage(
    args.domain,
    session,
    pageTitle,
    wikitext,
    'Automated update of driver career points template (stint-aware)',
    args.env.WIKI_API_ENDPOINT,
  );
  await markKvSynced(args.env.F1_WIKI_STATE, kvKey);
  console.log(`Successfully updated ${pageTitle}!`);
}

async function buildStandingsSyncTasks(args: {
  env: any;
  domain: string;
  getSession: () => Promise<any>;
  fetched: Awaited<ReturnType<typeof fetchStandingsForSync>>;
  syncDrivers: boolean;
  syncConstructors: boolean;
  registry: TeamDriversRegistry | null;
  seasonRaceResults: any[];
}): Promise<Promise<void>[]> {
  const tasks: Promise<void>[] = [];
  if (args.syncDrivers) {
    tasks.push(
      syncCareerPointsPage({
        env: args.env,
        domain: args.domain,
        getSession: args.getSession,
        driverStandings: args.fetched.driverStandings,
        registry: args.registry,
        seasonRaceResults: args.seasonRaceResults,
      }),
    );
    tasks.push(
      syncSimpleStandingsPage({
        env: args.env,
        domain: args.domain,
        getSession: args.getSession,
        pageTitle: 'Template:Career_Results/Position/2026',
        pageKey: 'position',
        wikitext: generateCareerPositionWikitext(args.fetched.driverStandings),
        summary: 'Automated update of driver career positions template',
      }),
    );
  }
  if (args.syncConstructors) {
    tasks.push(
      syncSimpleStandingsPage({
        env: args.env,
        domain: args.domain,
        getSession: args.getSession,
        pageTitle: 'Template:Career_Results/Team_Position/2026',
        pageKey: 'team_position',
        wikitext: generateCareerTeamPositionWikitext(args.fetched.constructorStandings),
        summary: 'Automated update of constructor career positions template',
      }),
    );
  }
  return tasks;
}

function shouldRecordStandingsRound(
  expectedRound: number | undefined,
  fetched: Awaited<ReturnType<typeof fetchStandingsForSync>>,
  kv: any,
): boolean {
  return (
    Boolean(expectedRound) && fetched.driverFromRound && fetched.constructorFromRound && Boolean(kv)
  );
}

function resolveStandingsSyncFlags(
  expectedRound: number | undefined,
  fetched: Awaited<ReturnType<typeof fetchStandingsForSync>>,
): { syncDrivers: boolean; syncConstructors: boolean } {
  const syncDrivers = expectedRound ? fetched.driverFromRound : fetched.driverStandings.length > 0;
  const syncConstructors = expectedRound
    ? fetched.constructorFromRound
    : fetched.constructorStandings.length > 0;
  return { syncDrivers, syncConstructors };
}

async function maybeFetchSeasonResults(
  expectedRound: number | undefined,
  registry: TeamDriversRegistry | null,
  apiCtx?: F1ApiContext,
): Promise<any[]> {
  if (!expectedRound || !registry) return [];
  return fetchSeasonRaceResults(2026, expectedRound, apiCtx);
}

export async function syncCareerStandingsTemplates(
  env: any,
  getSession: () => Promise<any>,
  apiCtx?: F1ApiContext,
  options?: CareerStandingsSyncOptions,
): Promise<void> {
  const domain = env.DEFAULT_WIKI_DOMAIN || 'f1.fandom.com';
  const expectedRound = options?.expectedRound;
  try {
    const fetched = await fetchStandingsForSync(2026, apiCtx, options);
    const { syncDrivers, syncConstructors } = resolveStandingsSyncFlags(expectedRound, fetched);
    if (!syncDrivers && !syncConstructors) return;

    const registry = options?.teamDriversRegistry ?? null;
    const seasonRaceResults = await maybeFetchSeasonResults(expectedRound, registry, apiCtx);
    const tasks = await buildStandingsSyncTasks({
      env,
      domain,
      getSession,
      fetched,
      syncDrivers,
      syncConstructors,
      registry,
      seasonRaceResults,
    });
    await Promise.all(tasks);
    if (shouldRecordStandingsRound(expectedRound, fetched, env.F1_WIKI_STATE)) {
      await trackedKvPut(env.F1_WIKI_STATE, careerStandingsRoundKey(), String(expectedRound));
    }
  } catch (e: any) {
    console.error('Failed to sync Career Results standings templates:', e.message);
  }
}

interface SingleStatsSyncArgs {
  env: any;
  domain: string;
  getSession: () => Promise<any>;
  round: number;
  templateName: string;
  cumulativeStats: Record<string, any>;
  raceName: string;
  winnerCode: string;
}

async function syncSingleStatsTemplate(args: SingleStatsSyncArgs): Promise<boolean> {
  const { env, domain, getSession, round, templateName, cumulativeStats, raceName, winnerCode } =
    args;
  const pageTitle = `Template:Stats/${templateName}`;
  const templateKvKey = statsTemplateKey(round, templateName);

  const pageInfo = await getPageContent(
    domain,
    pageTitle,
    undefined,
    env.WIKI_API_ENDPOINT,
    env.PROXY_SECRET,
    env.F1_WIKI_STATE,
  ).catch(() => ({ exists: false, content: '' }));
  if (!pageInfo.exists) {
    console.warn(`Template ${pageTitle} does not exist. Skipping.`);
    return false;
  }

  const prepared = prepareStatsTemplateUpdate(
    templateName,
    pageInfo.content,
    cumulativeStats,
    raceName ? { year: 2026, raceName, winnerCode } : undefined,
  );
  if (pageInfo.content.trim() === prepared.wikitext.trim()) {
    await markKvSynced(env.F1_WIKI_STATE, templateKvKey);
    return true;
  }
  if (await isKvSynced(env.F1_WIKI_STATE, templateKvKey)) {
    console.log(`${pageTitle} KV flag set but content differs; re-syncing.`);
  }

  try {
    const session = await getSession();
    await editPage(
      domain,
      session,
      pageTitle,
      prepared.wikitext,
      `Automated stats update up to 2026 Round ${round} (${raceName || `Round ${round}`})`,
      env.WIKI_API_ENDPOINT,
    );
    await markKvSynced(env.F1_WIKI_STATE, templateKvKey);
    return true;
  } catch (err: any) {
    console.error(`Failed to update ${pageTitle}: ${err.message}`);
    return false;
  }
}

const BASE_STATS_TEMPLATES = [
  'Distance',
  'DistanceLed',
  'Entries',
  'FastestLaps',
  'FrontRows',
  'Laps',
  'LapsLed',
  'Podiums',
  'Points',
  'Poles',
  'RacesLed',
  'Starts',
  'Wins',
  'Doubles',
  'HatTricks',
  'Grand Chelems',
];

const SPRINT_STATS_TEMPLATES = ['SprintFastestLaps', 'SprintPodiums', 'SprintPoles', 'SprintWins'];

function buildStatsTemplateList(isSprintWeekend: boolean, isFinalRound: boolean): string[] {
  const templates = [...BASE_STATS_TEMPLATES];
  if (isSprintWeekend) templates.push(...SPRINT_STATS_TEMPLATES);
  if (isFinalRound) templates.push('Championships');
  return templates;
}

async function resolveWinnerCode(
  round: number,
  apiCtx?: F1ApiContext,
  prefetchedGpResults?: any[],
): Promise<string> {
  try {
    const results = prefetchedGpResults ?? (await getRaceResult(2026, round, false, apiCtx));
    return results[0]?.driver?.code || 'VER';
  } catch {
    return 'VER';
  }
}

export async function runInPool<T>(
  tasks: (() => Promise<T>)[],
  concurrencyLimit: number,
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

export interface StatsTemplatesSyncOptions {
  env: any;
  getSession: () => Promise<any>;
  round: number;
  isSprintWeekend: boolean;
  isFinalRound: boolean;
  apiCtx?: F1ApiContext;
  schedule?: ScheduleRace[];
  prefetchedGpResults?: any[];
}

export async function syncStatsTemplates(opts: StatsTemplatesSyncOptions): Promise<void> {
  if (!isStatsSyncEnabled(opts.env)) return;
  const domain = opts.env.DEFAULT_WIKI_DOMAIN || 'f1.fandom.com';
  console.log(`Starting scheduled Stats Templates sync for round ${opts.round}...`);

  try {
    const cumulativeStats = await get2026CumulativeStats({
      env: opts.env,
      upToRound: opts.round,
      forceRefresh: false,
      ctx: opts.apiCtx,
      schedule: opts.schedule,
    });
    const seasonSchedule = opts.schedule ?? (await getSchedule(2026, opts.apiCtx));
    const raceName =
      seasonSchedule.find((r) => parseInt(r.round, 10) === opts.round)?.raceName || '';
    const winnerCode = await resolveWinnerCode(opts.round, opts.apiCtx, opts.prefetchedGpResults);
    const templates = buildStatsTemplateList(opts.isSprintWeekend, opts.isFinalRound);

    let session: any = null;
    const getSessionLocal = async () => {
      if (!session) session = await opts.getSession();
      return session;
    };

    const tasks = templates.map(
      (templateName) => () =>
        syncSingleStatsTemplate({
          env: opts.env,
          domain,
          getSession: getSessionLocal,
          round: opts.round,
          templateName,
          cumulativeStats,
          raceName,
          winnerCode,
        }),
    );
    await runInPool(tasks, 7);
  } catch (e: any) {
    console.error(`Scheduled stats templates sync failed: ${e.message}`);
  }
}
