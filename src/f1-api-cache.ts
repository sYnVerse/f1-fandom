/**
 * Jolpica API cache: in-memory + KV persistence, in-flight deduplication,
 * rate limiting, and 429 backoff. Create one context per cron invocation or HTTP request.
 */

import { trackedKvPut } from './kv-ops';

const MAX_ATTEMPTS = 2;
const RATE_LIMIT_BACKOFF_MS = 15_000;
const MIN_FETCH_INTERVAL_MS = 300;
const KV_CACHE_PREFIX = 'f1_api_cache:';

const TTL_SCHEDULE_CURRENT = 604_800;
const TTL_STANDINGS_FRESH = 86_400;
/** Short TTL while Jolpi standings lag behind the latest concluded race. */
const TTL_STANDINGS_STALE = 1_200;
const TTL_ROUND_DATA = 86_400;
const TTL_DEFAULT = 1_200;

/** Season the cron worker treats as the active championship year. */
export const ACTIVE_F1_SEASON = 2026;

/** `undefined` means no expiration (permanent KV entry). */
export type CacheTtl = number | undefined;

export interface CachedScheduleRace {
  round: string;
  date: string;
  time?: string;
  raceName?: string;
  Circuit?: { circuitId?: string };
  Qualifying?: { date: string; time?: string };
  Sprint?: { date: string; time?: string };
  FirstPractice?: { date: string; time?: string };
  SecondPractice?: { date: string; time?: string };
  ThirdPractice?: { date: string; time?: string };
  SprintQualifying?: { date: string; time?: string };
}

export interface F1ApiContext {
  readonly cache: Map<string, unknown>;
  readonly inFlight: Map<string, Promise<unknown>>;
  apiCallCount: number;
  kv?: any;
  /** Optional secret: wrangler secret put JOLPICA_API_KEY */
  apiKey?: string;
  latestConcludedRound?: number;
  /** Active season schedule; only updated by getSchedule(ACTIVE_F1_SEASON). */
  schedule?: CachedScheduleRace[];
  /** Championship year used for ctx.schedule updates (default ACTIVE_F1_SEASON). */
  activeSeasonYear?: number;
  lastFetchTime?: number;
  fetchQueuePromise?: Promise<void>;
  /** Test override for 429 backoff delay (ms). */
  testBackoffMs?: number;
}

export function createF1ApiContext(
  kv?: any,
  apiKey?: string,
  activeSeasonYear = ACTIVE_F1_SEASON,
): F1ApiContext {
  return {
    cache: new Map(),
    inFlight: new Map(),
    apiCallCount: 0,
    kv,
    apiKey,
    activeSeasonYear,
  };
}

export function createF1ApiContextFromEnv(env: {
  F1_WIKI_STATE?: any;
  JOLPICA_API_KEY?: string;
}): F1ApiContext {
  return createF1ApiContext(env.F1_WIKI_STATE, env.JOLPICA_API_KEY);
}

export type JolpicaUrlClass = 'schedule' | 'seasonStandings' | 'roundData' | 'other';

export function classifyJolpicaUrl(url: string): JolpicaUrlClass {
  const path = new URL(url).pathname;
  if (/\/\d{4}\.json$/.test(path)) return 'schedule';
  if (/\/\d{4}\/(driver|constructor)Standings\.json$/.test(path)) return 'seasonStandings';
  if (/\/\d{4}\/\d+\//.test(path)) return 'roundData';
  return 'other';
}

/** Round reported in a season standings payload, or 0 when missing. */
export function getSeasonStandingsRound(data: unknown): number {
  const lists = (
    data as { MRData?: { StandingsTable?: { StandingsLists?: Array<{ round?: string }> } } }
  )?.MRData?.StandingsTable?.StandingsLists;
  return lists?.[0]?.round ? parseInt(lists[0].round, 10) : 0;
}

/**
 * True when cached active-season standings are behind the latest concluded race.
 * Used to bust permanent/stale KV entries that would otherwise block Career Results updates.
 */
export function shouldRevalidateSeasonStandings(
  url: string,
  data: unknown,
  ctx?: F1ApiContext,
): boolean {
  if (classifyJolpicaUrl(url) !== 'seasonStandings') return false;
  const year = parseYearFromJolpicaUrl(url);
  if (year === null) return false;
  const activeYear = ctx?.activeSeasonYear ?? ACTIVE_F1_SEASON;
  if (year !== activeYear) return false;
  const latestConcluded = ctx?.latestConcludedRound ?? 0;
  if (latestConcluded <= 0) return false;
  return getSeasonStandingsRound(data) < latestConcluded;
}

/**
 * True when a round-specific standings payload reports a different round than the URL.
 * Busts permanent KV entries that froze prior-round points onto a later GP page.
 */
export function shouldRevalidateMismatchedRoundStandings(url: string, data: unknown): boolean {
  if (classifyJolpicaUrl(url) !== 'roundData') return false;
  const endpoint = parseRoundEndpoint(url);
  if (endpoint !== 'driverStandings' && endpoint !== 'constructorStandings') return false;
  const urlRound = parseRoundFromJolpicaUrl(url);
  if (urlRound === null) return false;
  const dataRound = getSeasonStandingsRound(data);
  return dataRound > 0 && dataRound !== urlRound;
}

function isRoundStandingsEndpoint(url: string): boolean {
  const endpoint = parseRoundEndpoint(url);
  return endpoint === 'driverStandings' || endpoint === 'constructorStandings';
}

function isRoundStandingsIncomplete(url: string, data: unknown): boolean {
  if (!isRoundStandingsEndpoint(url)) return false;
  const urlRound = parseRoundFromJolpicaUrl(url);
  const dataRound = getSeasonStandingsRound(data);
  return urlRound !== null && dataRound !== urlRound;
}

function hasAnyRacePayload(race: Record<string, unknown>): boolean {
  return (
    Boolean((race.Results as unknown[] | undefined)?.length) ||
    Boolean((race.SprintResults as unknown[] | undefined)?.length) ||
    Boolean((race.QualifyingResults as unknown[] | undefined)?.length) ||
    Boolean((race.Laps as unknown[] | undefined)?.length)
  );
}

function isRoundDataRaceEmpty(url: string, race: Record<string, unknown>): boolean {
  if (parseRoundEndpoint(url) === 'qualifying') {
    const qualiResults = race.QualifyingResults as Array<Record<string, unknown>> | undefined;
    return !qualiResults?.length || !qualifyingRawResultsHaveTimes(qualiResults);
  }
  return !hasAnyRacePayload(race);
}

function extractQualifyingResults(data: unknown): Array<Record<string, unknown>> | undefined {
  const mrData = (data as { MRData?: Record<string, unknown> })?.MRData;
  const raceTable = mrData?.RaceTable as { Races?: Array<Record<string, unknown>> } | undefined;
  const firstRace = raceTable?.Races?.[0];
  return firstRace?.QualifyingResults as Array<Record<string, unknown>> | undefined;
}

function hasNonEmptyRaceEntry(url: string, mr: Record<string, unknown>): boolean {
  const firstRace = (mr.RaceTable as { Races?: Array<Record<string, unknown>> } | undefined)
    ?.Races?.[0];
  return Boolean(firstRace && !isRoundDataRaceEmpty(url, firstRace));
}

function hasNonEmptyDrivers(mr: Record<string, unknown>): boolean {
  const drivers = (mr.DriverTable as { Drivers?: unknown[] } | undefined)?.Drivers;
  return Boolean(drivers?.length);
}

function isRoundDataResponseEmpty(
  url: string,
  mr: Record<string, unknown>,
  data: unknown,
): boolean {
  if (hasNonEmptyRaceEntry(url, mr)) return false;
  if (hasNonEmptyDrivers(mr)) return false;
  if (hasStandingsLists(mr)) return isRoundStandingsIncomplete(url, data);
  return true;
}

function hasRaces(mr: Record<string, unknown>): boolean {
  const races = (mr.RaceTable as { Races?: unknown[] } | undefined)?.Races;
  return Boolean(races?.length);
}

function hasStandingsLists(mr: Record<string, unknown>): boolean {
  const lists = (mr.StandingsTable as { StandingsLists?: unknown[] } | undefined)?.StandingsLists;
  return Boolean(lists?.length);
}

export function isResponseEmpty(url: string, data: unknown): boolean {
  const mr = (data as { MRData?: Record<string, unknown> })?.MRData;
  if (!mr) return true;

  const urlClass = classifyJolpicaUrl(url);
  if (urlClass === 'schedule') return !hasRaces(mr);
  if (urlClass === 'seasonStandings') return !hasStandingsLists(mr);
  if (urlClass === 'roundData') return isRoundDataResponseEmpty(url, mr, data);
  return false;
}

function qualifyingEntryHasTime(entry: Record<string, unknown>): boolean {
  return ['Q1', 'Q2', 'Q3'].some((key) => {
    const t = entry[key];
    return typeof t === 'string' && t.trim() !== '' && t !== 'nan';
  });
}

function qualifyingRawResultsHaveTimes(results: Array<Record<string, unknown>>): boolean {
  return results.some(qualifyingEntryHasTime);
}

/**
 * True when cached qualifying data has driver order but no session times.
 * Busts permanent KV entries that would otherwise freeze blank Q1/Q2/Q3 columns.
 */
export function shouldRevalidateIncompleteQualifying(url: string, data: unknown): boolean {
  if (classifyJolpicaUrl(url) !== 'roundData') return false;
  if (parseRoundEndpoint(url) !== 'qualifying') return false;
  const qualiResults = extractQualifyingResults(data);
  if (!qualiResults?.length) return false;
  return !qualifyingRawResultsHaveTimes(qualiResults);
}

export function parseYearFromJolpicaUrl(url: string): number | null {
  const match = new URL(url).pathname.match(/\/(\d{4})(?:\/|\.json)/);
  return match ? parseInt(match[1], 10) : null;
}

export function parseRoundFromJolpicaUrl(url: string): number | null {
  const match = new URL(url).pathname.match(/\/(\d{4})\/(\d+)\//);
  return match ? parseInt(match[2], 10) : null;
}

type RoundEndpoint =
  | 'results'
  | 'sprint'
  | 'qualifying'
  | 'laps'
  | 'drivers'
  | 'driverStandings'
  | 'constructorStandings'
  | 'other';

const VALID_ROUND_ENDPOINTS = new Set<RoundEndpoint>([
  'results',
  'sprint',
  'qualifying',
  'laps',
  'drivers',
  'driverStandings',
  'constructorStandings',
]);

function parseRoundEndpoint(url: string): RoundEndpoint {
  const match = new URL(url).pathname.match(/\/\d{4}\/\d+\/([^/.]+)\.json/);
  if (!match) return 'other';
  const endpoint = match[1] as RoundEndpoint;
  return VALID_ROUND_ENDPOINTS.has(endpoint) ? endpoint : 'other';
}

function getRaceStartDate(race: CachedScheduleRace): string {
  if (race.FirstPractice?.date) {
    return race.FirstPractice.date;
  }
  const raceDate = new Date(race.date);
  raceDate.setUTCDate(raceDate.getUTCDate() - 2);
  const y = raceDate.getUTCFullYear();
  const m = String(raceDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(raceDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getQualifyingEndTime(race: CachedScheduleRace): Date {
  if (race.Qualifying?.date) {
    const start = new Date(`${race.Qualifying.date}T${race.Qualifying.time || '00:00:00Z'}`);
    return new Date(start.getTime() + 60 * 60 * 1000);
  }
  const fallback = new Date(`${race.date}T00:00:00Z`);
  fallback.setUTCDate(fallback.getUTCDate() - 1);
  return new Date(fallback.getTime() + 18 * 60 * 60 * 1000);
}

function getRaceEndTime(race: CachedScheduleRace): Date {
  const start = new Date(`${race.date}T${race.time || '12:00:00Z'}`);
  return new Date(start.getTime() + 2 * 60 * 60 * 1000);
}

function getSprintEndTime(race: CachedScheduleRace): Date | null {
  if (!race.Sprint?.date) return null;
  const start = new Date(`${race.Sprint.date}T${race.Sprint.time || '00:00:00Z'}`);
  return new Date(start.getTime() + 45 * 60 * 1000);
}

function getFirstPracticeEndTime(race: CachedScheduleRace): Date | null {
  if (!race.FirstPractice?.date) return null;
  const start = new Date(`${getRaceStartDate(race)}T${race.FirstPractice.time || '00:00:00Z'}`);
  return new Date(start.getTime() + 60 * 60 * 1000);
}

function getSessionEndTimeForEndpoint(
  endpoint: RoundEndpoint,
  race: CachedScheduleRace,
): Date | null {
  switch (endpoint) {
    case 'qualifying':
      return getQualifyingEndTime(race);
    case 'sprint':
      return getSprintEndTime(race);
    case 'results':
    case 'laps':
    case 'driverStandings':
    case 'constructorStandings':
      return getRaceEndTime(race);
    case 'drivers': {
      const fp1End = getFirstPracticeEndTime(race);
      return fp1End ?? getQualifyingEndTime(race);
    }
    default:
      return null;
  }
}

export function isRoundDataSessionComplete(
  url: string,
  round: number,
  schedule?: CachedScheduleRace[],
  now = new Date(),
): boolean {
  const race = schedule?.find((r) => parseInt(r.round, 10) === round);
  if (!race) return false;
  const sessionEnd = getSessionEndTimeForEndpoint(parseRoundEndpoint(url), race);
  if (!sessionEnd) return false;
  return now >= sessionEnd;
}

function getSeasonStandingsTtl(data: unknown, latestConcluded: number): CacheTtl {
  const standingsRound = getSeasonStandingsRound(data);
  if (latestConcluded > 0 && standingsRound >= latestConcluded) {
    return TTL_STANDINGS_FRESH;
  }
  // Behind the latest concluded race (or unknown progress): short TTL so we keep polling.
  // Never permanently cache active-season standings — that froze Career Results templates.
  return TTL_STANDINGS_STALE;
}

function getRoundDataTtl(
  url: string,
  round: number,
  ctx: F1ApiContext | undefined,
  now: Date,
): CacheTtl {
  const latestConcluded = ctx?.latestConcludedRound ?? 0;
  if (latestConcluded > 0 && round < latestConcluded) return undefined;
  if (isRoundDataSessionComplete(url, round, ctx?.schedule, now)) return undefined;
  return TTL_ROUND_DATA;
}

const URL_CLASS_TTL_RESOLVERS: Record<
  JolpicaUrlClass,
  (url: string, data: unknown, ctx: F1ApiContext | undefined, now: Date) => CacheTtl
> = {
  schedule: () => TTL_SCHEDULE_CURRENT,
  seasonStandings: (_url, data, ctx) => getSeasonStandingsTtl(data, ctx?.latestConcludedRound ?? 0),
  roundData: (url, _data, ctx, now) => {
    const round = parseRoundFromJolpicaUrl(url);
    return round === null ? TTL_DEFAULT : getRoundDataTtl(url, round, ctx, now);
  },
  other: () => TTL_DEFAULT,
};

export function getCacheTtl(
  url: string,
  data: unknown,
  ctx?: F1ApiContext,
  now = new Date(),
): CacheTtl {
  if (isResponseEmpty(url, data)) return TTL_DEFAULT;
  const year = parseYearFromJolpicaUrl(url);
  if (year !== null && year < now.getUTCFullYear()) return undefined;
  return URL_CLASS_TTL_RESOLVERS[classifyJolpicaUrl(url)](url, data, ctx, now);
}

export function kvCacheKey(url: string): string {
  return `${KV_CACHE_PREFIX}${url}`;
}

const JOLPICA_BASE = 'https://api.jolpi.ca/ergast/f1';

/** Drop in-memory + KV season standings so the next fetch cannot reuse pre-race points. */
export async function invalidateSeasonStandingsCache(
  year: number,
  ctx?: F1ApiContext,
): Promise<void> {
  const urls = [
    `${JOLPICA_BASE}/${year}/driverStandings.json?limit=1000`,
    `${JOLPICA_BASE}/${year}/constructorStandings.json?limit=1000`,
  ];
  for (const url of urls) {
    ctx?.cache.delete(url);
    ctx?.inFlight.delete(url);
    if (ctx?.kv) {
      await ctx.kv.delete(kvCacheKey(url));
    }
  }
}

/** True when URL is already in the per-run memory cache or KV store. */
export async function isJolpicaUrlCached(url: string, ctx: F1ApiContext): Promise<boolean> {
  if (ctx.cache.has(url)) return true;
  if (!ctx.kv) return false;
  const raw = await ctx.kv.get(kvCacheKey(url));
  return raw !== null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRateLimit(ctx: F1ApiContext): Promise<void> {
  const prev = ctx.fetchQueuePromise ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  ctx.fetchQueuePromise = prev.then(async () => {
    const now = Date.now();
    const last = ctx.lastFetchTime ?? 0;
    const wait = Math.max(0, MIN_FETCH_INTERVAL_MS - (now - last));
    if (wait > 0) await sleep(wait);
    ctx.lastFetchTime = Date.now();
    release();
  });

  await gate;
}

function buildFetchInit(ctx?: F1ApiContext, extra?: RequestInit): RequestInit | undefined {
  if (!ctx?.apiKey && !extra) return extra;
  const headers = new Headers(extra?.headers);
  if (ctx?.apiKey) {
    headers.set('Authorization', `Bearer ${ctx.apiKey}`);
  }
  return { ...extra, headers };
}

async function throttledFetch(
  url: string,
  ctx: F1ApiContext,
  init?: RequestInit,
): Promise<Response> {
  await waitForRateLimit(ctx);
  return fetch(url, init);
}

/** Fetch from Jolpica with per-run caching, dedup, and 429 backoff. */
export async function fetchJolpica(url: string, ctx?: F1ApiContext): Promise<Response> {
  if (!ctx) {
    return fetchJolpicaUncached(url);
  }

  const cached = ctx.cache.get(url);
  if (cached instanceof Response) {
    return cached.clone();
  }

  const existing = ctx.inFlight.get(url);
  if (existing) {
    const res = (await existing) as Response;
    return res.clone();
  }

  const promise = fetchJolpicaUncached(url, ctx);
  ctx.inFlight.set(url, promise);

  try {
    const res = await promise;
    if (res.ok) {
      ctx.cache.set(url, res.clone());
    }
    return res;
  } finally {
    ctx.inFlight.delete(url);
  }
}

async function handleRateLimitRetry(
  url: string,
  attempt: number,
  ctx?: F1ApiContext,
): Promise<Error> {
  const err = new Error('Jolpica API error: Too Many Requests');
  if (attempt >= MAX_ATTEMPTS) return err;
  const delay = ctx?.testBackoffMs ?? RATE_LIMIT_BACKOFF_MS;
  console.warn(`Jolpica 429 on ${url}, backing off ${delay}ms before one retry...`);
  await sleep(delay);
  return err;
}

async function executeSingleJolpicaAttempt(
  url: string,
  attempt: number,
  ctx: F1ApiContext | undefined,
  fetchInit: RequestInit | undefined,
): Promise<Response | null> {
  if (ctx) ctx.apiCallCount++;
  const res = ctx ? await throttledFetch(url, ctx, fetchInit) : await fetch(url, fetchInit);
  if (res.status === 429) {
    const err = await handleRateLimitRetry(url, attempt, ctx);
    if (attempt >= MAX_ATTEMPTS) throw err;
    return null;
  }
  if (!res.ok) {
    throw new Error(`Jolpica API error: ${res.statusText}`);
  }
  return res;
}

async function fetchJolpicaUncached(
  url: string,
  ctx?: F1ApiContext,
  init?: RequestInit,
): Promise<Response> {
  const fetchInit = buildFetchInit(ctx, init);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const res = await executeSingleJolpicaAttempt(url, attempt, ctx, fetchInit);
    if (res) return res;
  }
  throw new Error('Jolpica API error: Too Many Requests');
}

function getRevalidationReason(url: string, data: unknown, ctx: F1ApiContext): string | null {
  if (shouldRevalidateSeasonStandings(url, data, ctx)) {
    return `Revalidating stale season standings cache (round ${getSeasonStandingsRound(data)} < concluded ${ctx.latestConcludedRound}): ${url}`;
  }
  if (shouldRevalidateMismatchedRoundStandings(url, data)) {
    return `Revalidating mismatched round standings cache (payload round ${getSeasonStandingsRound(data)} != url round ${parseRoundFromJolpicaUrl(url)}): ${url}`;
  }
  if (shouldRevalidateIncompleteQualifying(url, data)) {
    return `Revalidating incomplete qualifying cache (driver order without session times): ${url}`;
  }
  return null;
}

async function readValidKvCache<T>(
  url: string,
  ctx: F1ApiContext | undefined,
  parse: (data: unknown) => T,
): Promise<{ hit: true; value: T } | { hit: false }> {
  if (!ctx?.kv) return { hit: false };
  const raw = await ctx.kv.get(kvCacheKey(url));
  if (!raw) return { hit: false };

  const data = JSON.parse(raw);
  const revalidationMsg = getRevalidationReason(url, data, ctx);
  if (revalidationMsg) {
    console.log(revalidationMsg);
    return { hit: false };
  }
  const parsed = parse(data);
  ctx.cache.set(url, parsed);
  return { hit: true, value: parsed };
}

async function writeKvCacheIfNonEmpty(
  url: string,
  rawText: string,
  data: unknown,
  ctx: F1ApiContext,
): Promise<void> {
  if (!ctx.kv || isResponseEmpty(url, data)) return;
  const ttl = getCacheTtl(url, data, ctx);
  if (ttl === undefined) {
    await trackedKvPut(ctx.kv, kvCacheKey(url), rawText);
  } else {
    await trackedKvPut(ctx.kv, kvCacheKey(url), rawText, { expirationTtl: ttl });
  }
}

function getInMemoryOrInFlight<T>(
  url: string,
  ctx?: F1ApiContext,
): { hit: boolean; value?: Promise<T> | T } {
  if (!ctx) return { hit: false };
  const cached = ctx.cache.get(url);
  if (cached !== undefined && !(cached instanceof Response)) {
    return { hit: true, value: cached as T };
  }
  const existing = ctx.inFlight.get(url);
  if (existing) {
    return { hit: true, value: existing as Promise<T> };
  }
  return { hit: false };
}

async function loadAndCacheJolpicaJson<T>(
  url: string,
  ctx: F1ApiContext | undefined,
  parse: (data: unknown) => T,
): Promise<T> {
  const kvResult = await readValidKvCache(url, ctx, parse);
  if (kvResult.hit) return kvResult.value;

  const res = await fetchJolpicaUncached(url, ctx);
  const rawText = await res.text();
  const data = JSON.parse(rawText);
  const parsed = parse(data);

  if (ctx) {
    ctx.cache.set(url, parsed);
    await writeKvCacheIfNonEmpty(url, rawText, data, ctx);
  }
  return parsed;
}

/** Run a cached JSON fetch; deduplicates concurrent requests for the same URL. */
export async function cachedJolpicaJson<T>(
  url: string,
  ctx: F1ApiContext | undefined,
  parse: (data: unknown) => T,
): Promise<T> {
  const existing = getInMemoryOrInFlight<T>(url, ctx);
  if (existing.hit) return existing.value as T;

  const promise = loadAndCacheJolpicaJson(url, ctx, parse).finally(() => {
    ctx?.inFlight.delete(url);
  });
  ctx?.inFlight.set(url, promise);
  return promise;
}
