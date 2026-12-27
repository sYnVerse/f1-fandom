import { CachedScheduleRace, F1ApiContext } from './f1-api-cache';
import { trackedKvPut } from './kv-ops';
import { DRIVER_TO_CONSTRUCTOR_2026 } from './season-roster-2026';
import type {
  Constructor,
  Driver,
  DriverStanding,
  PracticeSessionData,
  QualifyingResult,
} from './f1-api';

export interface OpenF1Session {
  session_key: number;
  session_name: string;
  date_start: string;
  circuit_short_name?: string;
  circuit_key?: number;
  meeting_key?: number;
}

export interface OpenF1SessionResult {
  position: number;
  driver_number: number;
  duration: (number | null)[];
  gap_to_leader: (number | null)[];
  dns: boolean;
  dnf: boolean;
  dsq: boolean;
}

export interface OpenF1PracticeSessionResult {
  position: number;
  driver_number: number;
  duration?: number | null;
  gap_to_leader?: number | null;
  dns: boolean;
  dnf: boolean;
  dsq: boolean;
}

export interface OpenF1SessionDriver {
  driver_number: number;
  full_name: string;
  first_name: string;
  last_name: string;
  team_name: string;
  name_acronym: string;
}

export interface OpenF1QualifyingRequest {
  year: number;
  round: number;
  race: CachedScheduleRace;
  ctx?: F1ApiContext;
  currentDrivers?: DriverStanding[];
  prevDrivers?: DriverStanding[] | null;
  driversForRound?: Driver[];
  loadDriversForRound?: (year: number, round: number, ctx?: F1ApiContext) => Promise<Driver[]>;
}

const OPENF1_SESSION_MATCH_WINDOW_DAYS = 4;
const OPENF1_SESSION_RESULT_CACHE_TTL_SECONDS = 86400 * 30;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

const CIRCUIT_ALIAS_GROUPS: readonly string[][] = [
  ['americas', 'austin'],
  ['spa', 'spafrancorchamps'],
  ['ricard', 'lecastellet'],
  ['redbullring', 'spielberg'],
  ['hungaroring', 'hungaroring'],
  ['marinabay', 'singapore'],
  ['interlagos', 'saopaulo'],
];

const UNKNOWN_CONSTRUCTOR: Constructor = {
  constructorId: 'unknown',
  url: '',
  name: 'Unknown',
  nationality: '',
};

function normalizeCircuitToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

interface TokenPair {
  a: string;
  b: string;
}

function tokenMatchesAlias({ a, b }: TokenPair): boolean {
  return a.includes(b) || b.includes(a);
}

function tokensDirectlyMatch({ a, b }: TokenPair): boolean {
  return a === b || a.includes(b) || b.includes(a);
}

interface CircuitMatchPair {
  scheduleCircuitId: string;
  openF1ShortName: string;
}

function circuitsMatch({ scheduleCircuitId, openF1ShortName }: CircuitMatchPair): boolean {
  const scheduleToken = normalizeCircuitToken(scheduleCircuitId);
  const openF1Token = normalizeCircuitToken(openF1ShortName);
  if (!scheduleToken || !openF1Token) return false;
  if (tokensDirectlyMatch({ a: scheduleToken, b: openF1Token })) return true;

  return CIRCUIT_ALIAS_GROUPS.some((group) => {
    const matchesSchedule = group.some((token) =>
      tokenMatchesAlias({ a: scheduleToken, b: token }),
    );
    const matchesOpenF1 = group.some((token) => tokenMatchesAlias({ a: openF1Token, b: token }));
    return matchesSchedule && matchesOpenF1;
  });
}

interface SessionCircuitFilterInput {
  sessions: OpenF1Session[];
  circuitId?: string;
}

function filterSessionsByCircuit({
  sessions,
  circuitId,
}: SessionCircuitFilterInput): OpenF1Session[] {
  if (!circuitId) return sessions;
  const byCircuit = sessions.filter(
    (session) =>
      session.circuit_short_name &&
      circuitsMatch({ scheduleCircuitId: circuitId, openF1ShortName: session.circuit_short_name }),
  );
  return byCircuit.length > 0 ? byCircuit : sessions;
}

interface SessionDateMatchInput {
  sessions: OpenF1Session[];
  race: CachedScheduleRace;
  targetDateStr: string;
}

function matchOpenF1SessionNearDate({
  sessions,
  race,
  targetDateStr,
}: SessionDateMatchInput): OpenF1Session | undefined {
  const targetMs = new Date(`${targetDateStr}T12:00:00Z`).getTime();
  const candidates = filterSessionsByCircuit({ sessions, circuitId: race.Circuit?.circuitId });

  let best: OpenF1Session | undefined;
  let bestDiffMs = Infinity;
  for (const session of candidates) {
    const diffMs = Math.abs(new Date(session.date_start).getTime() - targetMs);
    const withinWindow = diffMs / MS_PER_DAY <= OPENF1_SESSION_MATCH_WINDOW_DAYS;
    if (withinWindow && diffMs < bestDiffMs) {
      best = session;
      bestDiffMs = diffMs;
    }
  }
  return best;
}

/** Pick the closest Sprint Qualifying session for a race weekend (exported for tests). */
export function matchOpenF1SprintQualifyingSession(
  sessions: OpenF1Session[],
  race: CachedScheduleRace,
  round: number,
): OpenF1Session | undefined {
  const targetDateStr = race.SprintQualifying?.date ?? race.date;
  const best = matchOpenF1SessionNearDate({ sessions, race, targetDateStr });
  if (!best) {
    console.warn(
      `No matching OpenF1 Sprint Qualifying session found for round ${round} (${race.raceName || 'Unknown'})`,
    );
  }
  return best;
}

/** Pick the closest Qualifying session for a race weekend (exported for tests). */
export function matchOpenF1QualifyingSession(
  sessions: OpenF1Session[],
  race: CachedScheduleRace,
  round: number,
): OpenF1Session | undefined {
  const targetDateStr = race.Qualifying?.date ?? race.date;
  const best = matchOpenF1SessionNearDate({ sessions, race, targetDateStr });
  if (!best) {
    console.warn(
      `No matching OpenF1 Qualifying session found for round ${round} (${race.raceName || 'Unknown'})`,
    );
  }
  return best;
}

function hasPathTraversal(url: string): boolean {
  return url.includes('/../') || /\/%2e%2e\//i.test(url);
}

function isAllowedOpenF1Url(parsedUrl: URL): boolean {
  const validHost = parsedUrl.hostname === 'api.openf1.org';
  const validProtocol = parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:';
  return validHost && validProtocol;
}

function buildValidatedOpenF1Url(url: string): string {
  if (hasPathTraversal(url)) throw new Error('Invalid URL');
  try {
    const parsedUrl = new URL(url);
    if (!isAllowedOpenF1Url(parsedUrl)) throw new Error('Invalid URL');
    return parsedUrl.href;
  } catch {
    throw new Error('Invalid URL');
  }
}

interface OpenF1CacheReadArgs {
  cacheKey: string;
  ctx?: F1ApiContext;
}

async function readOpenF1Cache<T>({
  cacheKey,
  ctx,
}: OpenF1CacheReadArgs): Promise<{ hit: true; value: T } | { hit: false }> {
  if (!ctx) return { hit: false };
  if (ctx.cache.has(cacheKey)) {
    return { hit: true, value: ctx.cache.get(cacheKey) as T };
  }
  if (!ctx.kv) return { hit: false };
  const raw = await ctx.kv.get(`f1_api_cache:${cacheKey}`);
  if (!raw) return { hit: false };
  const data = JSON.parse(raw) as T;
  ctx.cache.set(cacheKey, data);
  return { hit: true, value: data };
}

interface OpenF1CacheWriteArgs {
  cacheKey: string;
  rawText: string;
  data: unknown;
  ctx?: F1ApiContext;
  expirationTtl?: number;
}

async function writeOpenF1Cache(args: OpenF1CacheWriteArgs): Promise<void> {
  const { cacheKey, rawText, data, ctx, expirationTtl } = args;
  if (!ctx) return;
  ctx.cache.set(cacheKey, data);
  if (!ctx.kv) return;
  const kvKey = `f1_api_cache:${cacheKey}`;
  if (expirationTtl !== undefined) {
    await trackedKvPut(ctx.kv, kvKey, rawText, { expirationTtl });
  } else {
    await trackedKvPut(ctx.kv, kvKey, rawText);
  }
}

interface OpenF1FetchCacheArgs {
  validatedUrl: string;
  cacheKey: string;
  ctx?: F1ApiContext;
  expirationTtl?: number;
}

async function fetchAndCacheOpenF1Json<T>({
  validatedUrl,
  cacheKey,
  ctx,
  expirationTtl,
}: OpenF1FetchCacheArgs): Promise<T> {
  console.log(`Fetching from OpenF1: ${validatedUrl}`);
  if (ctx) ctx.apiCallCount++;

  const res = await fetch(validatedUrl);
  if (!res.ok) {
    throw new Error(`OpenF1 API error: ${res.statusText}`);
  }
  const rawText = await res.text();
  const data = JSON.parse(rawText) as T;
  await writeOpenF1Cache({ cacheKey, rawText, data, ctx, expirationTtl });
  return data;
}

export async function fetchOpenF1Json<T>(
  url: string,
  ctx?: F1ApiContext,
  expirationTtl?: number,
): Promise<T> {
  const validatedUrl = buildValidatedOpenF1Url(url);
  const cacheKey = `openf1:${validatedUrl}`;
  const cached = await readOpenF1Cache<T>({ cacheKey, ctx });
  if (cached.hit) return cached.value;

  const existing = ctx?.inFlight.get(cacheKey);
  if (existing) return existing as Promise<T>;

  const promise = fetchAndCacheOpenF1Json<T>({
    validatedUrl,
    cacheKey,
    ctx,
    expirationTtl,
  }).finally(() => {
    ctx?.inFlight.delete(cacheKey);
  });
  ctx?.inFlight.set(cacheKey, promise);
  return promise;
}

export function formatOpenF1Time(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '';
  const minutes = Math.floor(seconds / 60);
  const [rawInt, rawDec] = (seconds % 60).toFixed(3).split('.');
  const secInt = rawInt.padStart(2, '0');
  const secDec = rawDec || '000';
  return minutes > 0 ? `${minutes}:${secInt}.${secDec}` : `${secInt}.${secDec}`;
}

/** Format a single SQ segment, handling DNS/DSQ and missing times (exported for tests). */
export function formatOpenF1SessionSegmentTime(
  seconds: number | null | undefined,
  result: Pick<OpenF1SessionResult, 'dns' | 'dsq' | 'dnf'>,
  segmentIndex: number,
): string {
  if (result.dns) return segmentIndex === 0 ? 'DNS' : '';
  if (result.dsq) return segmentIndex === 0 ? 'DSQ' : '';
  if (seconds === null || seconds === undefined) return '';
  return formatOpenF1Time(seconds);
}

function addStandingsConstructors(
  lookup: Map<string, Constructor>,
  standings?: DriverStanding[] | null,
): void {
  for (const standing of standings ?? []) {
    const first = standing.Constructors?.[0];
    if (first && !lookup.has(standing.Driver.driverId)) {
      lookup.set(standing.Driver.driverId, first);
    }
  }
}

function addResultConstructors(
  lookup: Map<string, Constructor>,
  results?: Array<{ driver?: Driver; constructor?: Constructor }> | null,
): void {
  for (const row of results ?? []) {
    const id = row.driver?.driverId;
    if (!id || !row.constructor) continue;
    if (!lookup.has(id)) lookup.set(id, row.constructor);
  }
}

function buildConstructorLookup(
  currentDrivers?: DriverStanding[],
  prevDrivers?: DriverStanding[] | null,
  resultsWithConstructors?: Array<{ driver?: Driver; constructor?: Constructor }> | null,
): Map<string, Constructor> {
  const lookup = new Map<string, Constructor>();
  addStandingsConstructors(lookup, currentDrivers);
  addStandingsConstructors(lookup, prevDrivers);
  addResultConstructors(lookup, resultsWithConstructors);
  return lookup;
}

export function constructorFromSeasonRoster(driverId: string): Constructor | null {
  const constructorId = DRIVER_TO_CONSTRUCTOR_2026[driverId];
  if (!constructorId) return null;
  return { constructorId, url: '', name: constructorId, nationality: '' };
}

/**
 * Resolve constructors without per-driver Jolpica calls.
 * Order: standings / bulk results → 2026 season roster. Never N× /drivers/{id}/constructors.json.
 */
function resolveConstructorsForDrivers(
  driverIds: string[],
  currentDrivers?: DriverStanding[],
  prevDrivers?: DriverStanding[] | null,
): Map<string, Constructor> {
  const lookup = buildConstructorLookup(currentDrivers, prevDrivers);
  for (const driverId of new Set(driverIds)) {
    if (lookup.has(driverId)) continue;
    const roster = constructorFromSeasonRoster(driverId);
    if (roster) lookup.set(driverId, roster);
  }
  return lookup;
}

interface StandingsDriverLookup {
  standings: DriverStanding[] | null | undefined;
  driverId: string;
}

function findConstructorInStandings({
  standings,
  driverId,
}: StandingsDriverLookup): Constructor | null {
  const match = standings?.find((x) => x.Driver.driverId === driverId);
  return match?.Constructors?.[0] ?? null;
}

export function resolveSingleDriverConstructor(
  driverId: string,
  currentDrivers?: DriverStanding[],
  prevDrivers?: DriverStanding[] | null,
): Constructor | null {
  return (
    findConstructorInStandings({ standings: currentDrivers, driverId }) ??
    findConstructorInStandings({ standings: prevDrivers, driverId }) ??
    constructorFromSeasonRoster(driverId)
  );
}

function createPlaceholderDriver(driverNumStr: string): Driver {
  return {
    driverId: `driver_${driverNumStr}`,
    permanentNumber: driverNumStr,
    code: 'DRV',
    url: '',
    givenName: 'Driver',
    familyName: `#${driverNumStr}`,
    dateOfBirth: '',
    nationality: '',
  };
}

interface DriverNumberLookup {
  numStr: string;
  drivers: Driver[];
  currentDrivers?: DriverStanding[];
  prevDrivers?: DriverStanding[] | null;
}

function findDriverByNumber({
  numStr,
  drivers,
  currentDrivers,
  prevDrivers,
}: DriverNumberLookup): Driver {
  const direct = drivers.find((d) => d.permanentNumber === numStr);
  if (direct) return direct;
  const fromCurrent = currentDrivers?.find((s) => s.Driver.permanentNumber === numStr)?.Driver;
  if (fromCurrent) return fromCurrent;
  const fromPrev = prevDrivers?.find((s) => s.Driver.permanentNumber === numStr)?.Driver;
  return fromPrev ?? createPlaceholderDriver(numStr);
}

async function mapOpenF1ResultsToQualifying(
  req: OpenF1QualifyingRequest,
  results: OpenF1SessionResult[],
): Promise<QualifyingResult[]> {
  results.sort((a, b) => a.position - b.position);
  const drivers =
    req.driversForRound ??
    (req.loadDriversForRound
      ? await req.loadDriversForRound(req.year, req.round, req.ctx).catch(() => [])
      : []);

  const resolvedDrivers = results.map((r) =>
    findDriverByNumber({
      numStr: r.driver_number.toString(),
      drivers,
      currentDrivers: req.currentDrivers,
      prevDrivers: req.prevDrivers,
    }),
  );
  const constructorLookup = resolveConstructorsForDrivers(
    resolvedDrivers.map((d) => d.driverId),
    req.currentDrivers,
    req.prevDrivers,
  );

  return results.map((r, index) => {
    const driver = resolvedDrivers[index];
    return {
      number: r.driver_number.toString(),
      position: r.position.toString(),
      driver,
      constructor: constructorLookup.get(driver.driverId) ?? UNKNOWN_CONSTRUCTOR,
      Q1: formatOpenF1SessionSegmentTime(r.duration?.[0], r, 0),
      Q2: formatOpenF1SessionSegmentTime(r.duration?.[1], r, 1),
      Q3: formatOpenF1SessionSegmentTime(r.duration?.[2], r, 2),
    };
  });
}

async function fetchOpenF1QualifyingBySession(
  req: OpenF1QualifyingRequest,
  sessions: OpenF1Session[] | null | undefined,
  matcher: (
    sessions: OpenF1Session[],
    race: CachedScheduleRace,
    round: number,
  ) => OpenF1Session | undefined,
  label: string,
): Promise<QualifyingResult[]> {
  if (!sessions?.length) {
    console.warn(`No OpenF1 ${label} sessions found for year ${req.year}`);
    return [];
  }
  const matched = matcher(sessions, req.race, req.round);
  if (!matched) return [];

  console.log(
    `Matched OpenF1 ${label} session_key ${matched.session_key} for ${req.race.raceName || 'Unknown'}`,
  );
  const results = await fetchOpenF1Json<OpenF1SessionResult[]>(
    `https://api.openf1.org/v1/session_result?session_key=${matched.session_key}`,
    req.ctx,
    OPENF1_SESSION_RESULT_CACHE_TTL_SECONDS,
  );
  if (!results?.length) {
    console.warn(`No OpenF1 ${label} results found for session_key ${matched.session_key}`);
    return [];
  }
  return mapOpenF1ResultsToQualifying(req, results);
}

export async function getOpenF1SprintQualifyingFromRequest(
  req: OpenF1QualifyingRequest,
): Promise<QualifyingResult[]> {
  const baseUrl = `https://api.openf1.org/v1/sessions?session_name=Sprint%20Qualifying&year=${req.year}`;
  let sessions = await fetchOpenF1Json<OpenF1Session[]>(baseUrl, req.ctx, 86400 * 7);
  if (!sessions?.length) {
    const fallbackUrl = baseUrl.replace('Sprint%20Qualifying', 'Sprint%20Shootout');
    sessions = await fetchOpenF1Json<OpenF1Session[]>(fallbackUrl, req.ctx, 86400 * 7);
  }
  return fetchOpenF1QualifyingBySession(
    req,
    sessions,
    matchOpenF1SprintQualifyingSession,
    'Sprint Qualifying',
  );
}

export async function getOpenF1QualifyingFromRequest(
  req: OpenF1QualifyingRequest,
): Promise<QualifyingResult[]> {
  const url = `https://api.openf1.org/v1/sessions?session_name=Qualifying&year=${req.year}`;
  const sessions = await fetchOpenF1Json<OpenF1Session[]>(url, req.ctx, 86400 * 7);
  return fetchOpenF1QualifyingBySession(req, sessions, matchOpenF1QualifyingSession, 'Qualifying');
}

interface PracticeTargetDateInput {
  race: CachedScheduleRace;
  sessionNumber: 1 | 2 | 3;
}

function getPracticeSessionTargetDate({ race, sessionNumber }: PracticeTargetDateInput): string {
  const bySession = {
    1: race.FirstPractice?.date,
    2: race.SecondPractice?.date,
    3: race.ThirdPractice?.date,
  };
  return bySession[sessionNumber] ?? race.date;
}

/** Pick the closest OpenF1 Practice session for a race weekend (exported for tests). */
export function matchOpenF1PracticeSession(
  sessions: OpenF1Session[],
  race: CachedScheduleRace,
  round: number,
  sessionNumber: 1 | 2 | 3,
): OpenF1Session | undefined {
  const sessionName = `Practice ${sessionNumber}`;
  const namedSessions = sessions.filter((s) => s.session_name === sessionName);
  if (namedSessions.length === 0) return undefined;

  const targetDateStr = getPracticeSessionTargetDate({ race, sessionNumber });
  const best = matchOpenF1SessionNearDate({ sessions: namedSessions, race, targetDateStr });
  if (!best) {
    console.warn(
      `No matching OpenF1 ${sessionName} session found for round ${round} (${race.raceName || 'Unknown'})`,
    );
  }
  return best;
}

export function formatOpenF1PracticeTime(
  result: Pick<OpenF1PracticeSessionResult, 'duration' | 'dns' | 'dsq'>,
): string {
  if (result.dns) return 'DNS';
  if (result.dsq) return 'DSQ';
  if (result.duration === null || result.duration === undefined) return '';
  return formatOpenF1Time(result.duration);
}

function titleCaseWord(word: string): string {
  return word ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase() : word;
}

interface OpenF1DriverNameInput {
  driverNumber: number;
  sessionDriver: OpenF1SessionDriver | undefined;
  drivers: Driver[];
}

function resolveOpenF1DriverName({
  driverNumber,
  sessionDriver,
  drivers,
}: OpenF1DriverNameInput): string {
  const numStr = driverNumber.toString();
  const jolpicaDriver = drivers.find((d) => d.permanentNumber === numStr);
  if (jolpicaDriver) return `${jolpicaDriver.givenName} ${jolpicaDriver.familyName}`;
  if (sessionDriver)
    return `${titleCaseWord(sessionDriver.first_name)} ${titleCaseWord(sessionDriver.last_name)}`;
  return `Driver #${numStr}`;
}

export function convertOpenF1PracticeResults(
  results: OpenF1PracticeSessionResult[],
  sessionDrivers: OpenF1SessionDriver[],
  drivers: Driver[],
  mapNames?: (
    data: Record<string, PracticeSessionData>,
    drivers: Driver[],
  ) => Record<string, PracticeSessionData>,
): Record<string, PracticeSessionData> {
  const driverByNumber = new Map(sessionDrivers.map((d) => [d.driver_number, d]));
  const parsed: Record<string, PracticeSessionData> = {};

  for (const result of results) {
    const sessionDriver = driverByNumber.get(result.driver_number);
    const driverName = resolveOpenF1DriverName({
      driverNumber: result.driver_number,
      sessionDriver,
      drivers,
    });
    parsed[driverName] = {
      position: result.position.toString(),
      number: result.driver_number.toString(),
      driverName,
      teamName: sessionDriver?.team_name || '',
      time: formatOpenF1PracticeTime(result),
    };
  }
  return mapNames ? mapNames(parsed, drivers) : parsed;
}

export interface OpenF1PracticeRequest {
  year: number;
  round: number;
  race: CachedScheduleRace;
  sessionNumber: 1 | 2 | 3;
  drivers: Driver[];
  ctx?: F1ApiContext;
  mapNames?: (
    data: Record<string, PracticeSessionData>,
    drivers: Driver[],
  ) => Record<string, PracticeSessionData>;
}

export async function fetchOpenF1PracticeSession(
  req: OpenF1PracticeRequest,
): Promise<Record<string, PracticeSessionData> | null> {
  const encodedName = encodeURIComponent(`Practice ${req.sessionNumber}`);
  const sessionsUrl = `https://api.openf1.org/v1/sessions?session_name=${encodedName}&year=${req.year}`;
  const sessions = await fetchOpenF1Json<OpenF1Session[]>(sessionsUrl, req.ctx, 86400 * 7);
  if (!sessions?.length) {
    console.warn(`No OpenF1 ${encodedName} sessions found for year ${req.year}`);
    return null;
  }

  const matched = matchOpenF1PracticeSession(sessions, req.race, req.round, req.sessionNumber);
  if (!matched) return null;

  console.log(
    `Matched OpenF1 ${encodedName} session_key ${matched.session_key} for ${req.race.raceName || 'Unknown'}`,
  );
  const [results, sessionDrivers] = await Promise.all([
    fetchOpenF1Json<OpenF1PracticeSessionResult[]>(
      `https://api.openf1.org/v1/session_result?session_key=${matched.session_key}`,
      req.ctx,
      OPENF1_SESSION_RESULT_CACHE_TTL_SECONDS,
    ),
    fetchOpenF1Json<OpenF1SessionDriver[]>(
      `https://api.openf1.org/v1/drivers?session_key=${matched.session_key}`,
      req.ctx,
      86400,
    ),
  ]);

  if (!results?.length) {
    console.warn(`No OpenF1 practice results found for session_key ${matched.session_key}`);
    return null;
  }

  results.sort((a, b) => a.position - b.position);
  return convertOpenF1PracticeResults(results, sessionDrivers ?? [], req.drivers, req.mapNames);
}
