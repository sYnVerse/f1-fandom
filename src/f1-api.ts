import {
  cachedJolpicaJson,
  createF1ApiContext,
  createF1ApiContextFromEnv,
  F1ApiContext,
  isJolpicaUrlCached,
  invalidateSeasonStandingsCache,
  CachedScheduleRace,
  ACTIVE_F1_SEASON,
} from './f1-api-cache';
import { extractPdfText } from './fia-pdf-parser';
import { assertAllowedPracticeSessionUrl } from './url-allowlist';
import {
  constructorFromSeasonRoster,
  convertOpenF1PracticeResults as convertOpenF1PracticeResultsRaw,
  fetchOpenF1Json,
  fetchOpenF1PracticeSession,
  formatOpenF1PracticeTime,
  formatOpenF1SessionSegmentTime,
  formatOpenF1Time,
  getOpenF1QualifyingFromRequest,
  getOpenF1SprintQualifyingFromRequest,
  matchOpenF1PracticeSession,
  matchOpenF1QualifyingSession,
  matchOpenF1SprintQualifyingSession,
  resolveSingleDriverConstructor,
} from './openf1-api';
import type {
  OpenF1PracticeSessionResult,
  OpenF1Session,
  OpenF1SessionDriver,
  OpenF1SessionResult,
} from './openf1-api';

export {
  createF1ApiContext,
  createF1ApiContextFromEnv,
  F1ApiContext,
  ACTIVE_F1_SEASON,
  invalidateSeasonStandingsCache,
  fetchOpenF1Json,
  formatOpenF1PracticeTime,
  formatOpenF1SessionSegmentTime,
  formatOpenF1Time,
  matchOpenF1PracticeSession,
  matchOpenF1QualifyingSession,
  matchOpenF1SprintQualifyingSession,
};
export type {
  OpenF1PracticeSessionResult,
  OpenF1Session,
  OpenF1SessionDriver,
  OpenF1SessionResult,
};

export interface Driver {
  driverId: string;
  permanentNumber: string;
  code: string;
  url: string;
  givenName: string;
  familyName: string;
  dateOfBirth: string;
  nationality: string;
}

export interface Constructor {
  constructorId: string;
  url: string;
  name: string;
  nationality: string;
}

export interface RaceResult {
  number: string;
  position: string;
  positionText: string;
  grid: string;
  points: string;
  driver: Driver;
  constructor: Constructor;
  laps: string;
  status: string;
  Time?: {
    millis: string;
    time: string;
  };
  FastestLap?: {
    rank: string;
    lap: string;
    Time: {
      time: string;
    };
    AverageSpeed: {
      units: string;
      speed: string;
    };
  };
}

export interface QualifyingResult {
  number: string;
  position: string;
  driver: Driver;
  constructor: Constructor;
  Q1: string;
  Q2?: string;
  Q3?: string;
}

/** True when at least one driver has a real Q1/Q2/Q3 time (not blank/nan). */
export function hasQualifyingSessionTimes(
  results: Array<{ Q1?: string; Q2?: string; Q3?: string }>,
): boolean {
  return results.some((q) =>
    [q.Q1, q.Q2, q.Q3].some((t) => typeof t === 'string' && t.trim() !== '' && t !== 'nan'),
  );
}

export interface DriverStanding {
  position: string;
  positionText: string;
  points: string;
  wins: string;
  Driver: Driver;
  Constructors: Constructor[];
}

export interface ConstructorStanding {
  position: string;
  positionText: string;
  points: string;
  wins: string;
  Constructor: Constructor;
}

export interface ScheduleRace {
  season: string;
  round: string;
  url: string;
  raceName: string;
  Circuit: {
    circuitId: string;
    circuitName: string;
    Location: {
      lat: string;
      long: string;
      locality: string;
      country: string;
    };
  };
  date: string;
  time?: string;
  FirstPractice?: {
    date: string;
    time?: string;
  };
  SecondPractice?: {
    date: string;
    time?: string;
  };
  ThirdPractice?: {
    date: string;
    time?: string;
  };
  Qualifying?: {
    date: string;
    time?: string;
  };
  Sprint?: {
    date: string;
    time?: string;
  };
  SprintQualifying?: {
    date: string;
    time?: string;
  };
}

export interface PracticeSessionData {
  position: string;
  number: string;
  driverName: string;
  teamName: string;
  time: string;
}

export interface PracticeResults {
  FP1: Record<string, PracticeSessionData>;
  FP2: Record<string, PracticeSessionData>;
  FP3: Record<string, PracticeSessionData>;
}

const BASE_URL = 'https://api.jolpi.ca/ergast/f1';

function isSaoPauloRename(raceName: string, year: number): boolean {
  return (
    year >= 2021 && (raceName === 'Brazilian Grand Prix' || raceName === 'Sao Paulo Grand Prix')
  );
}

export function normalizeScheduleRaces(races: ScheduleRace[], year: number): ScheduleRace[] {
  return races.map((race) => {
    if (isSaoPauloRename(race.raceName, year)) {
      return { ...race, raceName: 'São Paulo Grand Prix' };
    }
    if (race.raceName === 'Barcelona Grand Prix' && year === 2026) {
      return { ...race, raceName: 'Barcelona-Catalunya Grand Prix' };
    }
    if (race.raceName === 'Bahrain Grand Prix in Malaysia' && year === 2026) {
      return { ...race, raceName: 'Bahrain Grand Prix' };
    }
    return race;
  });
}

function scheduleCacheKey(year: number): string {
  return `${BASE_URL}/${year}.json?limit=1000`;
}

/** Highest round whose race has ended (start + 2 hours). */
export function getLatestConcludedRound(schedule: ScheduleRace[], now = new Date()): number {
  let latest = 0;
  for (const race of schedule) {
    const start = new Date(`${race.date}T${race.time || '12:00:00Z'}`);
    const end = new Date(start.getTime() + 2 * 60 * 60 * 1000);
    if (now >= end) {
      latest = Math.max(latest, parseInt(race.round, 10));
    }
  }
  return latest;
}

// Fetch season schedule
export async function getSchedule(year: number, ctx?: F1ApiContext): Promise<ScheduleRace[]> {
  const url = scheduleCacheKey(year);
  const fromCache = ctx ? await isJolpicaUrlCached(url, ctx) : false;
  if (!fromCache) {
    console.log(`Fetching ${year} schedule from Jolpi...`);
  }
  const races = await cachedJolpicaJson(url, ctx, (data: any) => {
    const list = data.MRData.RaceTable.Races as ScheduleRace[];
    if (!list || list.length === 0) {
      throw new Error(`Jolpica API returned no races for ${year}`);
    }
    return normalizeScheduleRaces(list, year);
  });
  if (ctx) {
    const activeYear = ctx.activeSeasonYear ?? ACTIVE_F1_SEASON;
    if (year === activeYear) {
      ctx.latestConcludedRound = getLatestConcludedRound(races);
      ctx.schedule = races;
    }
  }
  return races;
}

/** Restore the active-season schedule on ctx after auxiliary schedule fetches. */
export function setActiveSeasonSchedule(ctx: F1ApiContext, races: ScheduleRace[]): void {
  ctx.schedule = races;
  ctx.latestConcludedRound = getLatestConcludedRound(races);
}

export async function getScheduleWithRetry(
  year: number,
  attempts = 3,
  delayMs = 1000,
  ctx?: F1ApiContext,
): Promise<ScheduleRace[]> {
  if (ctx) {
    return getSchedule(year, ctx);
  }

  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await getSchedule(year);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const backoff = delayMs * attempt;
        console.warn(
          `getSchedule(${year}) attempt ${attempt} failed, retrying in ${backoff}ms...`,
          error,
        );
        await new Promise((resolve) => setTimeout(resolve, backoff));
      }
    }
  }
  throw lastError;
}

function mapRaceResults(rawResults: any[]): RaceResult[] {
  return rawResults.map((r: any) => ({
    ...r,
    driver: r.Driver,
    constructor: r.Constructor,
  }));
}

function buildQualiPositionMap(qualiResults: QualifyingResult[]): Map<string, string> {
  const qualiMap = new Map<string, string>();
  for (const q of qualiResults) {
    if (q.driver?.driverId) qualiMap.set(q.driver.driverId, q.position);
  }
  return qualiMap;
}

function backfillMissingGridFromQuali(
  results: RaceResult[],
  qualiResults: QualifyingResult[],
): void {
  const qualiMap = buildQualiPositionMap(qualiResults);
  for (const r of results) {
    if (r.grid !== null && r.grid !== undefined) continue;
    const qualiPos = r.driver?.driverId ? qualiMap.get(r.driver.driverId) : undefined;
    if (qualiPos) r.grid = qualiPos;
  }
}

async function applyQualifyingGridFallback(
  year: number,
  round: number,
  results: RaceResult[],
  ctx?: F1ApiContext,
): Promise<void> {
  if (!results.some((r: any) => r.grid === null || r.grid === undefined)) return;
  try {
    const qualiResults = await getQualifyingResult(year, round, ctx);
    if (qualiResults.length > 0) backfillMissingGridFromQuali(results, qualiResults);
  } catch (e) {
    console.error('Failed to fetch qualifying fallback for grid:', e);
  }
}

// Fetch race results
export async function getRaceResult(
  year: number,
  round: number,
  isSprint = false,
  ctx?: F1ApiContext,
): Promise<RaceResult[]> {
  const endpoint = isSprint ? 'sprint' : 'results';
  const url = `${BASE_URL}/${year}/${round}/${endpoint}.json?limit=1000`;

  const results = await cachedJolpicaJson(url, ctx, (data: any) => {
    const races = data.MRData.RaceTable.Races;
    if (!races || races.length === 0) return [];
    const resultsKey = isSprint ? 'SprintResults' : 'Results';
    return mapRaceResults(races[0][resultsKey] || []);
  });

  await applyQualifyingGridFallback(year, round, results, ctx);
  return results;
}

// Fetch qualifying results
export async function getQualifyingResult(
  year: number,
  round: number,
  ctx?: F1ApiContext,
): Promise<QualifyingResult[]> {
  const url = `${BASE_URL}/${year}/${round}/qualifying.json?limit=1000`;
  return cachedJolpicaJson(url, ctx, (data: any) => {
    const races = data.MRData.RaceTable.Races;
    if (!races || races.length === 0) return [];
    const rawResults = races[0].QualifyingResults || [];
    return rawResults.map((q: any) => ({
      ...q,
      driver: q.Driver,
      constructor: q.Constructor,
    }));
  });
}

// Fetch driver standings
export async function getDriverStandings(
  year: number,
  round?: number,
  ctx?: F1ApiContext,
): Promise<DriverStanding[]> {
  const suffix = round ? `/${round}` : '';
  const url = `${BASE_URL}/${year}${suffix}/driverStandings.json?limit=1000`;
  return cachedJolpicaJson(url, ctx, (data: any) => {
    const lists = data.MRData.StandingsTable.StandingsLists;
    if (!lists || lists.length === 0) return [];
    // Reject payloads whose reported round does not match the requested round
    // (avoids publishing prior-round points onto a GP page after race end).
    if (round !== undefined) {
      const reported = lists[0].round ? parseInt(lists[0].round, 10) : 0;
      if (reported !== round) return [];
    }
    return lists[0].DriverStandings || [];
  });
}

// Fetch constructor standings
export async function getConstructorStandings(
  year: number,
  round?: number,
  ctx?: F1ApiContext,
): Promise<ConstructorStanding[]> {
  const suffix = round ? `/${round}` : '';
  const url = `${BASE_URL}/${year}${suffix}/constructorStandings.json?limit=1000`;
  return cachedJolpicaJson(url, ctx, (data: any) => {
    const lists = data.MRData.StandingsTable.StandingsLists;
    if (!lists || lists.length === 0) return [];
    if (round !== undefined) {
      const reported = lists[0].round ? parseInt(lists[0].round, 10) : 0;
      if (reported !== round) return [];
    }
    return lists[0].ConstructorStandings || [];
  });
}

// Fetch list of drivers for a race (to initialize practice entries)
export async function getDriversForRace(
  year: number,
  round: number,
  ctx?: F1ApiContext,
): Promise<Driver[]> {
  const url = `${BASE_URL}/${year}/${round}/drivers.json?limit=1000`;
  return cachedJolpicaJson(url, ctx, (data: any) => data.MRData.DriverTable.Drivers || []);
}

/** Season-wide driver list in one Jolpica call (no per-round walk). */
export async function getSeasonDrivers(year: number, ctx?: F1ApiContext): Promise<Driver[]> {
  const url = `${BASE_URL}/${year}/drivers.json?limit=1000`;
  return cachedJolpicaJson(url, ctx, (data: any) => data.MRData.DriverTable.Drivers || []);
}

async function tryFetchDriversStep(
  label: string,
  loader: () => Promise<Driver[]>,
): Promise<Driver[] | null> {
  try {
    const drivers = await loader();
    return drivers.length > 0 ? drivers : null;
  } catch (e: any) {
    console.warn(`${label}:`, e?.message || e);
    return null;
  }
}

/**
 * Resolve drivers for a round with bulk endpoints only.
 * Prefer the round list; on true empty/error use season drivers (1 call), then at most
 * one prior round. Never walks R-1…R-N (that amplified Jolpica 429s).
 */
export async function getDriversForRaceWithFallback(
  year: number,
  round: number,
  ctx?: F1ApiContext,
): Promise<Driver[]> {
  const current = await tryFetchDriversStep(
    `getDriversForRace(${year}, ${round}) failed; trying season drivers instead of prior-round walk`,
    () => getDriversForRace(year, round, ctx),
  );
  if (current) return current;

  const season = await tryFetchDriversStep(`getSeasonDrivers(${year}) failed`, () =>
    getSeasonDrivers(year, ctx),
  );
  if (season) return season;

  if (round > 1) {
    const prev = await tryFetchDriversStep(
      `getDriversForRace(${year}, ${round - 1}) prior-round fallback failed`,
      () => getDriversForRace(year, round - 1, ctx),
    );
    if (prev) return prev;
  }
  return [];
}

/** Collect unique Driver objects from standings / race / quali payloads (0 extra Jolpica calls). */
export function driversFromBulkPayloads(sources: {
  standings?: DriverStanding[] | null;
  results?: Array<{ driver?: Driver }> | null;
  quali?: Array<{ driver?: Driver }> | null;
}): Driver[] {
  const byId = new Map<string, Driver>();
  const add = (driver?: Driver) => {
    if (driver?.driverId && !byId.has(driver.driverId)) {
      byId.set(driver.driverId, driver);
    }
  };
  for (const s of sources.standings ?? []) add(s.Driver);
  for (const r of sources.results ?? []) add(r.driver);
  for (const q of sources.quali ?? []) add(q.driver);
  return [...byId.values()];
}

/** Fetch lap chart data for a round (used by stats). */
export async function getLapChart(
  year: number,
  round: number,
  ctx?: F1ApiContext,
): Promise<Array<{ Timings: Array<{ driverId: string }> }>> {
  const url = `${BASE_URL}/${year}/${round}/laps.json?limit=2000`;
  return cachedJolpicaJson(url, ctx, (data: any) => {
    const races = data?.MRData?.RaceTable?.Races || data?.MRData?.LapsTable?.Races || [];
    return races[0]?.Laps || [];
  });
}

/**
 * F1.com practice HTML often concatenates the 3-letter TLA onto the driver name
 * (e.g. "Paul AronARO", "George RussellRUS") when span tags are stripped.
 * Detect a lowercase letter (incl. common diacritics) immediately followed by 3 A-Z chars.
 */
export function driverNameHasGluedTla(name: string): boolean {
  return /[a-zà-öø-ÿáéíóúüñ][A-Z]{3}$/.test(name.trim());
}

/** Peel a trailing glued TLA from an F1.com-scraped driver name. */
export function stripTrailingDriverTla(name: string): string {
  const trimmed = name.trim();
  const match = trimmed.match(/^(.+[a-zà-öø-ÿáéíóúüñ])([A-Z]{3})$/);
  return match ? match[1] : trimmed;
}

export function practiceDataHasGluedDriverTlas(
  data: Record<string, PracticeSessionData> | null | undefined,
): boolean {
  if (!data) return false;
  return Object.values(data).some((d) => driverNameHasGluedTla(d.driverName));
}

function parsePracticeRowCells(rowHtml: string): string[] {
  const tdRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
  const cells: string[] = [];
  let tdMatch: RegExpExecArray | null;
  while ((tdMatch = tdRegex.exec(rowHtml)) !== null) {
    let text = tdMatch[1];
    let prev: string;
    do {
      prev = text;
      text = text.replace(/<[^>]*>/g, '');
    } while (text !== prev);
    cells.push(text.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim());
  }
  return cells;
}

function buildPracticeEntryFromCells(cells: string[]): PracticeSessionData | null {
  if (cells.length < 5 || !/^\d+$/.test(cells[0])) return null;
  return {
    position: cells[0],
    number: cells[1],
    driverName: cells[2],
    teamName: cells[3],
    time: cells[4],
  };
}

// Parse HTML string from F1.com practice session results
export function parsePracticeHTML(html: string): Record<string, PracticeSessionData> {
  const results: Record<string, PracticeSessionData> = {};
  const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRegex.exec(html)) !== null) {
    const entry = buildPracticeEntryFromCells(parsePracticeRowCells(trMatch[1]));
    if (entry) results[entry.driverName] = entry;
  }
  return results;
}

const CUSTOM_DRIVER_NAME_MAP: Record<string, string> = {
  'nico hulkenberg': 'Nico Hülkenberg',
  nicohulkenberghul: 'Nico Hülkenberg',
  'nico hülkenberghul': 'Nico Hülkenberg',
  'nico hülkenberg': 'Nico Hülkenberg',
  'ryo hirakawa': 'Ryō Hirakawa',
  'ryō hirakawa': 'Ryō Hirakawa',
  ryohirakawa: 'Ryō Hirakawa',
  'franco colapintocol': 'Franco Colapinto',
  'gabriel bortoletobor': 'Gabriel Bortoleto',
  'kimi antonelliant': 'Andrea Kimi Antonelli',
  'andrea kimi antonelliant': 'Andrea Kimi Antonelli',
};

function buildDriverLookupMap(drivers: Driver[]): Record<string, Driver> {
  const mapping: Record<string, Driver> = {};
  for (const driver of drivers) {
    const withTla = `${driver.givenName}${driver.familyName}${driver.code}`.replace(/[\s'-]/g, '');
    const withoutTla = `${driver.givenName}${driver.familyName}`.replace(/[\s'-]/g, '');
    mapping[withTla.toLowerCase()] = driver;
    mapping[withoutTla.toLowerCase()] = driver;
    mapping[driver.driverId.toLowerCase()] = driver;
    mapping[`${driver.givenName} ${driver.familyName}`.toLowerCase()] = driver;
  }
  return mapping;
}

function pairFuzzyMatches(a: string, b: string): boolean {
  return a.includes(b) || b.includes(a);
}

function findMatchingDriver(
  rawName: string,
  strippedRaw: string,
  mapping: Record<string, Driver>,
): Driver | null {
  const cleanKey = strippedRaw.replace(/[\s'-]/g, '').toLowerCase();
  const cleanKeyWithTla = rawName.replace(/[\s'-]/g, '').toLowerCase();
  const exact = mapping[cleanKeyWithTla] ?? mapping[cleanKey];
  if (exact) return exact;

  for (const [key, driver] of Object.entries(mapping)) {
    if (pairFuzzyMatches(cleanKeyWithTla, key) || pairFuzzyMatches(cleanKey, key)) {
      return driver;
    }
  }
  return null;
}

function resolveCustomDriverName(rawName: string, strippedRaw: string): string {
  const strippedLower = strippedRaw.toLowerCase();
  const rawLower = rawName.toLowerCase();
  for (const [key, value] of Object.entries(CUSTOM_DRIVER_NAME_MAP)) {
    if (pairFuzzyMatches(strippedLower, key) || pairFuzzyMatches(rawLower, key)) {
      return value;
    }
  }
  return strippedRaw;
}

// Map practice results using fetched drivers to resolve name formats
export function mapDriverNames(
  scrapedData: Record<string, PracticeSessionData>,
  drivers: Driver[],
): Record<string, PracticeSessionData> {
  const mappedResults: Record<string, PracticeSessionData> = {};
  const mapping = buildDriverLookupMap(drivers);

  for (const [rawName, data] of Object.entries(scrapedData)) {
    const strippedRaw = stripTrailingDriverTla(rawName);
    const matchedDriver = findMatchingDriver(rawName, strippedRaw, mapping);
    const resolvedName = matchedDriver
      ? `${matchedDriver.givenName} ${matchedDriver.familyName}`
      : resolveCustomDriverName(rawName, strippedRaw);
    mappedResults[resolvedName] = { ...data, driverName: resolvedName };
  }
  return mappedResults;
}

export interface PracticeSessionFetchResult {
  data: Record<string, PracticeSessionData>;
  source: 'openf1' | 'f1com';
  /** True when raw F1.com HTML names had glued TLAs before mapDriverNames stripped them. */
  rawHadGluedTlas?: boolean;
}

// Main scrape runner for practice sessions
export async function scrapePracticeSession(
  url: string,
  drivers: Driver[],
): Promise<PracticeSessionFetchResult> {
  // Strict host/path allowlist (www.formula1.com practice results only).
  const validatedUrl = assertAllowedPracticeSessionUrl(url);

  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.5',
  };

  const res = await fetch(validatedUrl, { headers, redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) {
    throw new Error('Practice scrape redirect rejected');
  }
  if (!res.ok) throw new Error(`Failed to fetch F1.com practice page: Status ${res.status}`);
  const html = await res.text();

  const parsed = parsePracticeHTML(html);
  const rawHadGluedTlas = practiceDataHasGluedDriverTlas(parsed);
  return {
    data: mapDriverNames(parsed, drivers),
    source: 'f1com',
    rawHadGluedTlas,
  };
}

const RACING_KEY_MAPPING: Record<string, string> = {
  australian: 'australia',
  bahrain: 'bahrain',
  'saudi arabian': 'saudi-arabia',
  chinese: 'china',
  miami: 'miami',
  'emilia romagna': 'emilia-romagna',
  monaco: 'monaco',
  canadian: 'canada',
  spanish: 'spain',
  austrian: 'austria',
  british: 'great-britain',
  hungarian: 'hungary',
  belgian: 'belgium',
  dutch: 'netherlands',
  italian: 'italy',
  azerbaijan: 'azerbaijan',
  singapore: 'singapore',
  'united states': 'united-states',
  mexican: 'mexico',
  'mexico city': 'mexico',
  brazilian: 'brazil',
  'são paulo': 'brazil',
  'sao paulo': 'brazil',
  'las vegas': 'las-vegas',
  qatar: 'qatar',
  'abu dhabi': 'abu-dhabi',
};

export function getF1RacingKey(raceName: string): string {
  const nameLower = raceName.toLowerCase();
  for (const [key, val] of Object.entries(RACING_KEY_MAPPING)) {
    if (nameLower.includes(key)) {
      return val;
    }
  }
  return nameLower.replace(' grand prix', '').trim().replace(/\s+/g, '-');
}

/** Dynamic F1.com race ID for 2026 season (2-ID gap after Round 3). */
export function getF1comRaceId(year: number, round: number): string {
  if (year === 2026) {
    return round <= 3 ? String(1278 + round) : String(1280 + round);
  }
  return String(1278 + round);
}

export function buildPracticeSessionUrl(
  year: number,
  round: number,
  raceName: string,
  session: 1 | 2 | 3,
): string {
  const raceId = getF1comRaceId(year, round);
  const raceSlug = getF1RacingKey(raceName);
  return `https://www.formula1.com/en/results/${year}/races/${raceId}/${raceSlug}/practice/${session}`;
}

function cleanOfficialName(name: string): string {
  let titleCase = name.toLowerCase().replace(/(^|\s)\S/g, (l) => l.toUpperCase());
  titleCase = titleCase.replace(/\bDe\b/g, 'de');
  titleCase = titleCase.replace(/\bF1\b/gi, 'Formula 1');
  return titleCase;
}

export async function fetchOfficialRaceName(
  year: number,
  racingKey: string,
): Promise<string | null> {
  const url = `https://www.formula1.com/en/racing/${year}/${racingKey}`;
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    });
    if (!res.ok) return null;
    const html = await res.text();

    const nameMatch = html.match(/"@type"\s*:\s*"SportsEvent"[^}]+?"name"\s*:\s*"([^"]+)"/);
    if (nameMatch && nameMatch[1]) {
      return cleanOfficialName(nameMatch[1]);
    }

    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    if (titleMatch && titleMatch[1]) {
      return cleanOfficialName(titleMatch[1].replace(' - F1 Race', '').trim());
    }

    return null;
  } catch (e) {
    console.error('Error fetching official race name:', e);
    return null;
  }
}

interface RoundJolpicaFetchOptions {
  needQuali: boolean;
  needGpResults: boolean;
  needSprintResults: boolean;
  needStandings: boolean;
  needDrivers: boolean;
  hasSprint: boolean;
  needSprintQuali: boolean;
  race?: CachedScheduleRace;
}

interface RoundBulkPayloads {
  jolpicaQualiResults: QualifyingResult[];
  gpResults: RaceResult[];
  sprintResults: RaceResult[];
  currentDrivers: DriverStanding[];
  prevDrivers: DriverStanding[] | null;
  currentConstructors: ConstructorStanding[];
  prevConstructors: ConstructorStanding[] | null;
}

async function fetchRoundSessionPayloads(
  year: number,
  round: number,
  options: RoundJolpicaFetchOptions,
  ctx?: F1ApiContext,
): Promise<Pick<RoundBulkPayloads, 'jolpicaQualiResults' | 'gpResults' | 'sprintResults'>> {
  const fetchSprint = options.needSprintResults && options.hasSprint;
  const [jolpicaQualiResults, gpResults, sprintResults] = await Promise.all([
    options.needQuali ? getQualifyingResult(year, round, ctx).catch(() => []) : Promise.resolve([]),
    options.needGpResults
      ? getRaceResult(year, round, false, ctx).catch(() => [])
      : Promise.resolve([]),
    fetchSprint ? getRaceResult(year, round, true, ctx).catch(() => []) : Promise.resolve([]),
  ]);
  return { jolpicaQualiResults, gpResults, sprintResults };
}

async function fetchRoundStandingsPayloads(
  year: number,
  round: number,
  needStandings: boolean,
  ctx?: F1ApiContext,
): Promise<
  Pick<
    RoundBulkPayloads,
    'currentDrivers' | 'prevDrivers' | 'currentConstructors' | 'prevConstructors'
  >
> {
  const fetchPrev = needStandings && round > 1;
  const [currentDrivers, prevDrivers, currentConstructors, prevConstructors] = await Promise.all([
    needStandings ? getDriverStandings(year, round, ctx).catch(() => []) : Promise.resolve([]),
    fetchPrev ? getDriverStandings(year, round - 1, ctx).catch(() => null) : Promise.resolve(null),
    needStandings ? getConstructorStandings(year, round, ctx).catch(() => []) : Promise.resolve([]),
    fetchPrev
      ? getConstructorStandings(year, round - 1, ctx).catch(() => null)
      : Promise.resolve(null),
  ]);
  return { currentDrivers, prevDrivers, currentConstructors, prevConstructors };
}

async function fetchRoundBulkPayloads(
  year: number,
  round: number,
  options: RoundJolpicaFetchOptions,
  ctx?: F1ApiContext,
): Promise<RoundBulkPayloads> {
  const [sessions, standings] = await Promise.all([
    fetchRoundSessionPayloads(year, round, options, ctx),
    fetchRoundStandingsPayloads(year, round, options.needStandings, ctx),
  ]);
  return { ...sessions, ...standings };
}

function findRaceForRound(
  round: number,
  explicitRace: CachedScheduleRace | undefined,
  ctx?: F1ApiContext,
): CachedScheduleRace | undefined {
  return explicitRace ?? ctx?.schedule?.find((r) => parseInt(r.round, 10) === round);
}

async function resolveRoundDrivers(
  year: number,
  round: number,
  bulk: RoundBulkPayloads,
  ctx?: F1ApiContext,
): Promise<Driver[]> {
  const derived = driversFromBulkPayloads({
    standings: bulk.currentDrivers.length > 0 ? bulk.currentDrivers : bulk.prevDrivers,
    results: [...bulk.gpResults, ...bulk.sprintResults],
    quali: bulk.jolpicaQualiResults,
  });
  if (derived.length > 0) return derived;
  return getDriversForRaceWithFallback(year, round, ctx).catch(() => []);
}

async function applyOpenF1QualifyingFallback(
  year: number,
  round: number,
  race: CachedScheduleRace | undefined,
  bulk: RoundBulkPayloads,
  drivers: Driver[],
  ctx?: F1ApiContext,
): Promise<QualifyingResult[]> {
  const jolpicaQuali = bulk.jolpicaQualiResults;
  if (hasQualifyingSessionTimes(jolpicaQuali) || !race) return jolpicaQuali;

  const openF1Quali = await getOpenF1QualifyingFromRequest({
    year,
    round,
    race,
    ctx,
    currentDrivers: bulk.currentDrivers,
    prevDrivers: bulk.prevDrivers,
    driversForRound: drivers,
  }).catch((e) => {
    console.error('Failed to fetch OpenF1 Qualifying results:', e);
    return [] as QualifyingResult[];
  });

  if (hasQualifyingSessionTimes(openF1Quali)) {
    const reason = jolpicaQuali.length > 0 ? 'lacked times' : 'empty';
    console.log(
      `Jolpica qualifying ${reason} for round ${round}; using OpenF1 fallback (${openF1Quali.length} drivers).`,
    );
    return openF1Quali;
  }
  if (jolpicaQuali.length > 0) {
    console.log(
      `Qualifying results for round ${round} have driver order but no session times yet; will retry later.`,
    );
  }
  return jolpicaQuali;
}

async function fetchRoundSprintQuali(
  year: number,
  round: number,
  race: CachedScheduleRace | undefined,
  bulk: RoundBulkPayloads,
  drivers: Driver[],
  ctx?: F1ApiContext,
): Promise<QualifyingResult[]> {
  if (!race) {
    console.warn(
      `Could not find race for round ${round} in schedule cache for Sprint Qualifying fetch.`,
    );
    return [];
  }
  return getOpenF1SprintQualifyingFromRequest({
    year,
    round,
    race,
    ctx,
    currentDrivers: bulk.currentDrivers,
    prevDrivers: bulk.prevDrivers,
    driversForRound: drivers,
  }).catch((e) => {
    console.error('Failed to fetch OpenF1 Sprint Qualifying results:', e);
    return [];
  });
}

/**
 * Batch-fetch Jolpica data for a race round in one pass (deduplicated via ctx).
 */
export async function fetchRoundJolpicaData(
  year: number,
  round: number,
  options: RoundJolpicaFetchOptions,
  ctx?: F1ApiContext,
): Promise<{
  qualiResults: QualifyingResult[];
  gpResults: RaceResult[];
  sprintResults: RaceResult[];
  sprintQualiResults: QualifyingResult[];
  drivers: Driver[];
  currentDrivers: DriverStanding[];
  prevDrivers: DriverStanding[] | null;
  currentConstructors: ConstructorStanding[];
  prevConstructors: ConstructorStanding[] | null;
}> {
  const bulk = await fetchRoundBulkPayloads(year, round, options, ctx);
  const needDrivers = options.needDrivers || options.needSprintQuali || options.needQuali;
  const drivers = needDrivers ? await resolveRoundDrivers(year, round, bulk, ctx) : [];
  const race = findRaceForRound(round, options.race, ctx);

  const qualiResults = options.needQuali
    ? await applyOpenF1QualifyingFallback(year, round, race, bulk, drivers, ctx)
    : bulk.jolpicaQualiResults;
  const sprintQualiResults =
    options.needSprintQuali && options.hasSprint
      ? await fetchRoundSprintQuali(year, round, race, bulk, drivers, ctx)
      : [];

  return {
    qualiResults,
    gpResults: bulk.gpResults,
    sprintResults: bulk.sprintResults,
    sprintQualiResults,
    drivers,
    currentDrivers: bulk.currentDrivers,
    prevDrivers: bulk.prevDrivers,
    currentConstructors: bulk.currentConstructors,
    prevConstructors: bulk.prevConstructors,
  };
}

export async function parsePDF(pdfBuffer: Uint8Array): Promise<string> {
  return extractPdfText(pdfBuffer);
}

export function getFiaRaceNameSlug(raceName: string): string {
  return raceName
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, '')
    .trim()
    .replace(/\s+/g, '_');
}

export function buildFiaEntryListUrl(year: number, raceName: string): string {
  const raceNameSlug = getFiaRaceNameSlug(raceName);
  return `https://www.fia.com/system/files/decision-document/${year}_${raceNameSlug}_-_entry_list.pdf`;
}

export async function fetchFiaEntryListText(
  year: number,
  raceName: string,
): Promise<string | null> {
  const url = buildFiaEntryListUrl(year, raceName);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) {
      console.warn(`FIA Entry List PDF not found (HTTP ${res.status}): ${url}`);
      return null;
    }
    const pdfBuf = new Uint8Array(await res.arrayBuffer());
    return await parsePDF(pdfBuf);
  } catch (e: any) {
    console.warn(`Failed to fetch or parse FIA Entry List PDF from ${url}:`, e.message);
    return null;
  }
}

/** @deprecated Prefer standings/results/roster — per-driver Jolpica constructor URLs are not used. */
export async function getDriverConstructorForSeason(
  _year: number,
  driverId: string,
  _ctx?: F1ApiContext,
): Promise<Constructor | null> {
  return constructorFromSeasonRoster(driverId);
}

export async function getDriverConstructor(
  _year: number,
  driverId: string,
  _ctx?: F1ApiContext,
  currentDrivers?: DriverStanding[],
  prevDrivers?: DriverStanding[] | null,
): Promise<Constructor | null> {
  return resolveSingleDriverConstructor(driverId, currentDrivers, prevDrivers);
}

export function convertOpenF1PracticeResults(
  results: OpenF1PracticeSessionResult[],
  sessionDrivers: OpenF1SessionDriver[],
  drivers: Driver[],
): Record<string, PracticeSessionData> {
  return convertOpenF1PracticeResultsRaw(results, sessionDrivers, drivers, mapDriverNames);
}

export async function getOpenF1SprintQualifyingResult(
  year: number,
  round: number,
  race: CachedScheduleRace,
  ctx?: F1ApiContext,
  currentDrivers?: DriverStanding[],
  prevDrivers?: DriverStanding[] | null,
  driversForRound?: Driver[],
): Promise<QualifyingResult[]> {
  return getOpenF1SprintQualifyingFromRequest({
    year,
    round,
    race,
    ctx,
    currentDrivers,
    prevDrivers,
    driversForRound,
    loadDriversForRound: getDriversForRaceWithFallback,
  });
}

export async function getOpenF1QualifyingResult(
  year: number,
  round: number,
  race: CachedScheduleRace,
  ctx?: F1ApiContext,
  currentDrivers?: DriverStanding[],
  prevDrivers?: DriverStanding[] | null,
  driversForRound?: Driver[],
): Promise<QualifyingResult[]> {
  return getOpenF1QualifyingFromRequest({
    year,
    round,
    race,
    ctx,
    currentDrivers,
    prevDrivers,
    driversForRound,
    loadDriversForRound: getDriversForRaceWithFallback,
  });
}

export async function getOpenF1PracticeSessionResult(
  year: number,
  round: number,
  race: CachedScheduleRace,
  sessionNumber: 1 | 2 | 3,
  drivers: Driver[],
  ctx?: F1ApiContext,
): Promise<Record<string, PracticeSessionData> | null> {
  return fetchOpenF1PracticeSession({
    year,
    round,
    race,
    sessionNumber,
    drivers,
    ctx,
    mapNames: mapDriverNames,
  });
}

/** Fetch practice results from OpenF1, falling back to F1.com scraping when unavailable. */
export async function getPracticeSessionWithFallback(
  year: number,
  round: number,
  raceName: string,
  race: CachedScheduleRace,
  sessionNumber: 1 | 2 | 3,
  drivers: Driver[],
  ctx?: F1ApiContext,
): Promise<PracticeSessionFetchResult | null> {
  try {
    const openF1Results = await getOpenF1PracticeSessionResult(
      year,
      round,
      race,
      sessionNumber,
      drivers,
      ctx,
    );
    if (openF1Results && Object.keys(openF1Results).length > 0) {
      return { data: openF1Results, source: 'openf1' };
    }
  } catch (e: any) {
    console.warn(`OpenF1 Practice ${sessionNumber} fetch failed for round ${round}: ${e.message}`);
  }

  const url = buildPracticeSessionUrl(year, round, raceName, sessionNumber);
  console.log(`Falling back to F1.com scrape for Practice ${sessionNumber}: ${url}`);
  try {
    return await scrapePracticeSession(url, drivers);
  } catch (e: any) {
    console.warn(`F1.com Practice ${sessionNumber} scrape failed for round ${round}: ${e.message}`);
    return null;
  }
}
