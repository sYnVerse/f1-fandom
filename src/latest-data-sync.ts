import {
  F1ApiContext,
  getLatestConcludedRound,
  getRaceResult,
  getSchedule,
  ScheduleRace,
} from './f1-api';
import { editPage, getPageContent } from './wiki';
import {
  EventInfo,
  formatDesktopDate,
  formatMobileDate,
  generateLatestEventsWikitext,
} from './wikitext-generator';
import { isKvSynced, latestDataKey, latestNewsEventsKey, markKvSynced } from './sync-kv';

export const ACTIVE_SEASON = 2026;

export type LatestDataValues = {
  number: number;
  gp: string;
  gpnumber: number;
};

/** Parse Template:Latest_Data switch values from page wikitext. */
export function parseLatestDataTemplate(wikitext: string): LatestDataValues | null {
  const numberMatch = wikitext.match(/\|number\s*=\s*(\d+)/i);
  const gpMatch = wikitext.match(/\|gp[ \t]*=[ \t]*(\[\[[^[\]\r\n]+\]\])/i);
  const gpnumberMatch = wikitext.match(/\|gpnumber\s*=\s*(\d+)/i);
  const allPresent = Boolean(numberMatch) && Boolean(gpMatch) && Boolean(gpnumberMatch);
  if (!allPresent) return null;
  return {
    number: parseInt(numberMatch![1], 10),
    gp: gpMatch![1].trim(),
    gpnumber: parseInt(gpnumberMatch![1], 10),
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

interface GpNumberIncrementInput {
  current: LatestDataValues;
  year: number;
  round: number;
}

function computeGpNumberIncrement({ current, year, round }: GpNumberIncrementInput): number | null {
  const yearMatch = current.gp.match(/\[\[(\d{4})\s+/);
  const currentGpYear = yearMatch ? parseInt(yearMatch[1], 10) : NaN;
  const sameYear = !Number.isNaN(currentGpYear) && currentGpYear === year;
  if (sameYear && round < current.number) return null;
  return sameYear && round > current.number ? round - current.number : 1;
}

/**
 * Compute the next Latest_Data values after a completed GP.
 * gpnumber increments by 1 per completed grand prix round (by round delta within a season).
 */
export function computeNextLatestDataValues(
  current: LatestDataValues | null,
  year: number,
  round: number,
  raceName: string,
): LatestDataValues {
  if (!current) {
    throw new Error(
      'Cannot compute gpnumber without an existing Template:Latest_Data baseline (number/gp/gpnumber).',
    );
  }
  const gp = `[[${year} ${raceName}]]`;
  if (current.gp === gp && current.number === round) return { ...current, gp };

  const increment = computeGpNumberIncrement({ current, year, round });
  if (increment === null) return current;
  return { number: round, gp, gpnumber: current.gpnumber + increment };
}

function latestDataMatches(current: LatestDataValues | null, next: LatestDataValues): boolean {
  if (!current) return false;
  return (
    current.number === next.number && current.gp === next.gp && current.gpnumber === next.gpnumber
  );
}

interface NextLatestDataInput {
  current: LatestDataValues | null;
  year: number;
  latestRound: number;
  raceName: string;
}

async function resolveNextLatestData({
  current,
  year,
  latestRound,
  raceName,
}: NextLatestDataInput): Promise<LatestDataValues | null> {
  try {
    return computeNextLatestDataValues(current, year, latestRound, raceName);
  } catch (e: any) {
    console.error(`Latest_Data compute failed: ${e.message}`);
    return null;
  }
}

interface RoundResultsCheckInput {
  year: number;
  latestRound: number;
  raceName: string;
  apiCtx?: F1ApiContext;
}

async function hasPublishedRoundResults({
  year,
  latestRound,
  raceName,
  apiCtx,
}: RoundResultsCheckInput): Promise<boolean> {
  try {
    const gpResults = await getRaceResult(year, latestRound, false, apiCtx);
    if (gpResults.length > 0) return true;
    console.log(
      `Round ${latestRound} (${raceName}) has concluded by time but race results are not published yet. Skipping Latest_Data sync.`,
    );
    return false;
  } catch (e: any) {
    console.warn(`Failed to fetch GP results for Latest_Data (round ${latestRound}): ${e.message}`);
    return false;
  }
}

async function findPendingLatestDataRace(
  env: any,
  schedule: ScheduleRace[],
  apiCtx?: F1ApiContext,
): Promise<{ round: number; race: ScheduleRace; kvKey: string } | null> {
  const round = apiCtx?.latestConcludedRound ?? getLatestConcludedRound(schedule);
  if (round <= 0) return null;
  const kvKey = latestDataKey(round);
  if (await isKvSynced(env.F1_WIKI_STATE, kvKey)) return null;
  const race = schedule.find((r) => parseInt(r.round, 10) === round);
  if (!race) return null;
  if (
    !(await hasPublishedRoundResults({
      year: ACTIVE_SEASON,
      latestRound: round,
      raceName: race.raceName,
      apiCtx,
    }))
  )
    return null;
  return { round, race, kvKey };
}

function isLatestDataAlreadySynced(
  pageInfo: { exists: boolean; content: string },
  expected: string,
  current: LatestDataValues | null,
  next: LatestDataValues,
): boolean {
  if (pageInfo.exists && pageInfo.content.trim() === expected.trim()) return true;
  return latestDataMatches(current, next);
}

/**
 * Update Template:Latest_Data after the latest completed GP has published race results.
 */
export async function syncLatestDataTemplate(
  env: any,
  getSession: () => Promise<any>,
  schedule: ScheduleRace[],
  apiCtx?: F1ApiContext,
): Promise<void> {
  const domain = env.DEFAULT_WIKI_DOMAIN || 'f1.fandom.com';
  const pageTitle = 'Template:Latest_Data';
  const target = await findPendingLatestDataRace(env, schedule, apiCtx);
  if (!target) return;

  const pageInfo = await getPageContent(
    domain,
    pageTitle,
    undefined,
    env.WIKI_API_ENDPOINT,
    env.PROXY_SECRET,
    env.F1_WIKI_STATE,
  );
  const current = pageInfo.exists ? parseLatestDataTemplate(pageInfo.content) : null;
  if (pageInfo.exists && !current) {
    console.error(
      `Could not parse ${pageTitle} contents. Skipping edit to avoid corrupting the page.`,
    );
    return;
  }

  const next = await resolveNextLatestData({
    current,
    year: ACTIVE_SEASON,
    latestRound: target.round,
    raceName: target.race.raceName,
  });
  if (!next) return;

  const expected = generateLatestDataWikitext(next);
  if (isLatestDataAlreadySynced(pageInfo, expected, current, next)) {
    await markKvSynced(env.F1_WIKI_STATE, target.kvKey);
    return;
  }

  const summary = `Automated Latest_Data update after ${ACTIVE_SEASON} ${target.race.raceName} (round ${target.round})`;
  await editPage(domain, await getSession(), pageTitle, expected, summary, env.WIKI_API_ENDPOINT);
  await markKvSynced(env.F1_WIKI_STATE, target.kvKey);
}

export function getRaceStartDate(race: any): string {
  if (race.FirstPractice?.date) return race.FirstPractice.date;
  const raceDate = new Date(race.date);
  raceDate.setUTCDate(raceDate.getUTCDate() - 2);
  const y = raceDate.getUTCFullYear();
  const m = String(raceDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(raceDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getRaceTimes(race: any): { startTime: Date; endTime: Date } {
  const startDateStr = getRaceStartDate(race);
  const startTimeStr = race.FirstPractice?.time || '00:00:00Z';
  return {
    startTime: new Date(`${startDateStr}T${startTimeStr}`),
    endTime: new Date(`${race.date}T23:59:59Z`),
  };
}

function buildEventInfoFromRace(race: ScheduleRace): EventInfo {
  const { startTime, endTime } = getRaceTimes(race);
  const startDateStr = getRaceStartDate(race);
  return {
    year: race.season,
    name: race.raceName.replace(/\s+Grand\s+Prix/gi, '').trim(),
    fullName: race.raceName,
    dateRangeDesktop: formatDesktopDate(startDateStr, race.date),
    dateRangeMobile: formatMobileDate(startDateStr, race.date),
    startTime,
    endTime,
  };
}

function selectNewsEvents(
  events: EventInfo[],
  now: Date,
): {
  previousEvent: EventInfo | null;
  latestEvent: EventInfo | null;
  nextEvent: EventInfo | null;
  isLatestOngoing: boolean;
} {
  const pastEvents = events.filter((e) => e.endTime < now);
  const ongoingEvents = events.filter((e) => e.startTime <= now && now <= e.endTime);
  const futureEvents = events.filter((e) => now < e.startTime);
  const isLatestOngoing = ongoingEvents.length > 0;
  return {
    previousEvent: isLatestOngoing
      ? pastEvents[pastEvents.length - 1] || null
      : pastEvents[pastEvents.length - 2] || null,
    latestEvent: isLatestOngoing ? ongoingEvents[0] : pastEvents[pastEvents.length - 1] || null,
    nextEvent: futureEvents[0] || null,
    isLatestOngoing,
  };
}

interface AdjacentSchedulesInput {
  seasonYear: number;
  apiCtx?: F1ApiContext;
}

async function fetchAdjacentSchedules({
  seasonYear,
  apiCtx,
}: AdjacentSchedulesInput): Promise<ScheduleRace[]> {
  const fetchSafe = (yr: number) =>
    getSchedule(yr, apiCtx).catch((error) => {
      console.warn(`Failed to load ${yr} schedule (non-fatal):`, error);
      return [] as ScheduleRace[];
    });
  const [prevSchedule, nextSchedule] = await Promise.all([
    fetchSafe(seasonYear - 1),
    fetchSafe(seasonYear + 1),
  ]);
  return [...prevSchedule, ...nextSchedule];
}

interface StaleLatestEventInput {
  events: EventInfo[];
  latestEvent: EventInfo | null;
  seasonYear: number;
  now: Date;
}

function isStaleLatestEvent({
  events,
  latestEvent,
  seasonYear,
  now,
}: StaleLatestEventInput): boolean {
  const hasConcluded = events.some((e) => String(e.year) === String(seasonYear) && e.endTime < now);
  return Boolean(hasConcluded && latestEvent && Number(latestEvent.year) < seasonYear);
}

async function buildNewsEventsWikitext(
  currentSchedule: ScheduleRace[],
  apiCtx?: F1ApiContext,
): Promise<string | null> {
  const adjacent = await fetchAdjacentSchedules({ seasonYear: ACTIVE_SEASON, apiCtx });
  const events = [...adjacent, ...currentSchedule]
    .map(buildEventInfoFromRace)
    .sort((a, b) => a.endTime.getTime() - b.endTime.getTime());
  const now = new Date();
  const { previousEvent, latestEvent, nextEvent, isLatestOngoing } = selectNewsEvents(events, now);
  if (isStaleLatestEvent({ events, latestEvent, seasonYear: ACTIVE_SEASON, now })) {
    console.error(
      `Sanity check failed: ${ACTIVE_SEASON} has concluded races but latest event resolved to ${latestEvent?.year} ${latestEvent?.fullName}. Skipping edit.`,
    );
    return null;
  }
  return generateLatestEventsWikitext(previousEvent, latestEvent, nextEvent, isLatestOngoing);
}

export async function syncLatestNewsEvents(
  env: any,
  getSession: () => Promise<any>,
  currentSchedule: ScheduleRace[],
  apiCtx?: F1ApiContext,
): Promise<void> {
  if (!currentSchedule?.length) return;
  const domain = env.DEFAULT_WIKI_DOMAIN || 'f1.fandom.com';
  try {
    const wikitext = await buildNewsEventsWikitext(currentSchedule, apiCtx);
    if (!wikitext) return;
    const pageTitle = 'Template:Latest_F1_News/Events';
    const pageInfo = await getPageContent(
      domain,
      pageTitle,
      undefined,
      env.WIKI_API_ENDPOINT,
      env.PROXY_SECRET,
      env.F1_WIKI_STATE,
    );
    if (pageInfo.exists && pageInfo.content.trim() === wikitext.trim()) {
      await markKvSynced(env.F1_WIKI_STATE, latestNewsEventsKey());
      return;
    }
    const session = await getSession();
    await editPage(
      domain,
      session,
      pageTitle,
      wikitext,
      'Automated update of previous, latest, and next events',
      env.WIKI_API_ENDPOINT,
    );
    await markKvSynced(env.F1_WIKI_STATE, latestNewsEventsKey());
  } catch (e: any) {
    console.error('Failed to sync latest news events:', e.message);
  }
}
