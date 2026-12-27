import {
  F1ApiContext,
  fetchRoundJolpicaData,
  getSchedule,
  invalidateSeasonStandingsCache,
  ScheduleRace,
  setActiveSeasonSchedule,
} from './f1-api';
import { extractTestDriversFromCareerResults } from './wikitext-generator';
import { editPage, editPageWithRetry, getPageContent, loginToWiki } from './wiki';
import {
  isCareerStandingsBehind,
  shouldSyncCareerStandingsForRound,
} from './career-standings-owner';
import { parseTeamDriversRegistry, TeamDriversRegistry } from './team-drivers-registry';
import {
  generateStintAwareWikiResultsText,
  gpTemplateNeedsStintAliasUpgrade,
  mergeCareerResultsGpTemplate,
  sprintTemplateNeedsPositionFormatFix,
} from './career-results-stint';
import {
  allRequiredGpPageSectionsSynced,
  allStatsTemplatesSynced,
  careerStandingsRoundKey,
  clearCareerStandingsSynced,
  getGpPageSectionSyncState,
  gpCareerTemplateKey,
  gpPageSectionKey,
  GpPageSection,
  isCareerStintReprocessComplete,
  isKvSynced,
  isSprintCareerFormatReprocessComplete,
  isStatsSyncEnabled,
  legacySprintUpdatedKey,
  markCareerStintReprocessComplete,
  markKvSynced,
  markSprintCareerFormatReprocessComplete,
  sprintCareerTemplateKey,
} from './sync-kv';
import {
  clearPendingWikiEdit,
  listPendingWikiEditTitles,
  loadPendingWikiEdit,
  PendingWikiEdit,
} from './kv-ops';
import { isPlaceholder } from './infobox-helpers';
import { checkAndSendDailySummary } from './daily-summary';
import {
  ACTIVE_SEASON,
  getRaceStartDate,
  getRaceTimes,
  syncLatestDataTemplate,
  syncLatestNewsEvents,
} from './latest-data-sync';
import { syncCareerStandingsTemplates, syncStatsTemplates } from './stats-career-sync';
import { syncGpPageForRound } from './cron-gp-page';
import { CronContext, RoundData, RoundSyncState, RoundTiming } from './cron-types';

const ONE_HOUR_MS = 60 * 60 * 1000;
const TWO_HOURS_MS = 2 * ONE_HOUR_MS;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

interface DateOffsetSpec {
  date: string;
  time?: string;
  offsetMs: number;
}

function endAfterOffset({ date, time, offsetMs }: DateOffsetSpec): Date {
  return new Date(new Date(`${date}T${time || '00:00:00Z'}`).getTime() + offsetMs);
}

function getPracticeEndTime(practice?: { date: string; time?: string }): Date | null {
  return practice?.date
    ? endAfterOffset({ date: practice.date, time: practice.time, offsetMs: ONE_HOUR_MS })
    : null;
}

interface FallbackDayEndSpec {
  raceDate: string;
  daysBefore: number;
}

function getFallbackDayEnd({ raceDate, daysBefore }: FallbackDayEndSpec): Date {
  const d = new Date(`${raceDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - daysBefore);
  return new Date(d.getTime() + 18 * ONE_HOUR_MS);
}

function isConcluded(end: Date | null, now: Date): boolean {
  return Boolean(end && now >= end);
}

function resolveQualiEndTime(race: any): Date {
  if (race.Qualifying)
    return endAfterOffset({
      date: race.Qualifying.date,
      time: race.Qualifying.time,
      offsetMs: ONE_HOUR_MS,
    });
  return getFallbackDayEnd({ raceDate: race.date, daysBefore: 1 });
}

function resolveSprintQualiEndTime(race: any): Date | null {
  if (race.SprintQualifying)
    return endAfterOffset({
      date: race.SprintQualifying.date,
      time: race.SprintQualifying.time,
      offsetMs: ONE_HOUR_MS,
    });
  return race.Sprint ? getFallbackDayEnd({ raceDate: race.date, daysBefore: 2 }) : null;
}

function resolveFp1StartTime(race: any): Date | null {
  if (!race.FirstPractice) return null;
  return new Date(`${getRaceStartDate(race)}T${race.FirstPractice.time || '00:00:00Z'}`);
}

function computeRoundTiming(race: any, now: Date): RoundTiming {
  const qualiEnd = resolveQualiEndTime(race);
  const sprintQualiEnd = resolveSprintQualiEndTime(race);
  const fp1Start = resolveFp1StartTime(race);
  const sprintEndTime = race.Sprint
    ? endAfterOffset({ date: race.Sprint.date, time: race.Sprint.time, offsetMs: 45 * 60 * 1000 })
    : null;
  const raceEndTime = endAfterOffset({
    date: race.date,
    time: race.time || '12:00:00Z',
    offsetMs: TWO_HOURS_MS,
  });

  return {
    isQualiConcluded: now >= qualiEnd,
    isSprintQualiConcluded: isConcluded(sprintQualiEnd, now),
    isFp1Concluded: isConcluded(getPracticeEndTime(race.FirstPractice), now),
    isFp2Concluded: isConcluded(getPracticeEndTime(race.SecondPractice), now),
    isFp3Concluded: isConcluded(getPracticeEndTime(race.ThirdPractice), now),
    isBackgroundTime: isConcluded(
      fp1Start ? new Date(fp1Start.getTime() - ONE_HOUR_MS) : null,
      now,
    ),
    sprintEndTime,
    isSprintConcluded: isConcluded(sprintEndTime, now),
    raceEndTime,
    isRaceConcluded: now >= raceEndTime,
  };
}

async function applyPendingWikiEditSyncFlags(kv: any, pending: PendingWikiEdit): Promise<void> {
  if (pending.gpRound != null && pending.gpSections?.length) {
    for (const section of pending.gpSections) {
      await markKvSynced(kv, gpPageSectionKey(pending.gpRound, section as GpPageSection));
    }
  }
  for (const key of pending.syncKeys ?? []) {
    await markKvSynced(kv, key);
  }
}

interface PendingEditReplayContext {
  kv: any;
  domain: string;
  apiEndpoint: string | undefined;
  session: any;
}

async function replaySinglePendingEdit(
  ctx: PendingEditReplayContext,
  title: string,
): Promise<void> {
  const pending = await loadPendingWikiEdit(ctx.kv, title);
  if (!pending) {
    await clearPendingWikiEdit(ctx.kv, title);
    return;
  }
  try {
    const result = await editPageWithRetry(
      pending.domain || ctx.domain,
      ctx.session,
      pending.title,
      pending.text,
      pending.summary,
      pending.apiEndpoint || ctx.apiEndpoint,
      {
        persistOnFailure: true,
        meta: {
          gpRound: pending.gpRound,
          gpSections: pending.gpSections,
          syncKeys: pending.syncKeys,
        },
      },
    );
    if (result === 'published') {
      await applyPendingWikiEditSyncFlags(ctx.kv, pending);
      await clearPendingWikiEdit(ctx.kv, title);
    }
  } catch (e: any) {
    console.error(`  Failed to replay pending edit for "${title}": ${e.message}`);
  }
}

export async function flushPendingWikiEdits(
  env: any,
  domain: string,
  apiEndpoint: string | undefined,
  getSession: () => Promise<any>,
): Promise<void> {
  const kv = env.F1_WIKI_STATE;
  if (!kv) return;
  const titles = await listPendingWikiEditTitles(kv);
  if (titles.length === 0) return;
  const ctx: PendingEditReplayContext = { kv, domain, apiEndpoint, session: await getSession() };
  for (const title of titles) {
    await replaySinglePendingEdit(ctx, title);
  }
}

function emptyRoundData(): RoundData {
  return {
    qualiResults: [],
    gpResults: [],
    sprintResults: [],
    sprintQualiResults: [],
    drivers: [],
    currentDrivers: [],
    prevDrivers: null,
    currentConstructors: [],
    prevConstructors: null,
  };
}

function findActiveWeekendRace(schedule: ScheduleRace[], now: Date): any {
  return (
    schedule.find((race) => {
      const { startTime, endTime } = getRaceTimes(race);
      return now >= startTime && now <= endTime;
    }) ?? null
  );
}

function selectRacesToProcess(
  schedule: ScheduleRace[],
  now: Date,
  careerReprocessOnly: boolean,
): any[] {
  const concluded = schedule
    .filter((race) => now > new Date(`${race.date}T${race.time || '12:00:00Z'}`))
    .sort((a, b) => parseInt(b.round, 10) - parseInt(a.round, 10));
  const completedBatch = careerReprocessOnly ? concluded : concluded.slice(0, 2);
  const nextRace = schedule.find(
    (race) => now <= new Date(`${race.date}T${race.time || '12:00:00Z'}`),
  );

  const byRound = new Map<number, any>();
  for (const r of completedBatch) byRound.set(parseInt(r.round, 10), r);
  if (nextRace && !careerReprocessOnly) byRound.set(parseInt(nextRace.round, 10), nextRace);
  return Array.from(byRound.values()).sort((a, b) => parseInt(a.round, 10) - parseInt(b.round, 10));
}

async function loadTeamDriversRegistry(cron: CronContext): Promise<TeamDriversRegistry | null> {
  try {
    const title = `Template:Team Drivers/${ACTIVE_SEASON}`;
    const page = await getPageContent(
      cron.domain,
      title,
      undefined,
      cron.apiEndpoint,
      cron.proxySecret,
      cron.env.F1_WIKI_STATE,
    );
    if (!page.exists || !page.content) return null;
    return parseTeamDriversRegistry(ACTIVE_SEASON, page.content);
  } catch (e: any) {
    console.warn(`Could not load Team Drivers registry: ${e.message}`);
    return null;
  }
}

interface RoundKvFlagsInput {
  cron: CronContext;
  round: number;
  hasSprint: boolean;
  isFinalRound: boolean;
}

async function loadRoundKvFlags({ cron, round, hasSprint, isFinalRound }: RoundKvFlagsInput) {
  const kv = cron.env.F1_WIKI_STATE;
  const gpCareerKey = gpCareerTemplateKey(round);
  const sprintCareerKey = sprintCareerTemplateKey(round);
  if (!kv) {
    return {
      gpCareerKey,
      sprintCareerKey,
      gpCareerTemplateSynced: false,
      sprintCareerTemplateSynced: false,
      statsTemplatesSynced: !cron.statsSyncEnabled,
      gpPageSectionState: {} as Record<GpPageSection, boolean>,
      standingsSourceRound: null,
    };
  }
  const [
    gpCareerTemplateSynced,
    sprintCareerTemplateSynced,
    statsTemplatesSynced,
    gpPageSectionState,
    standingsSourceRound,
  ] = await Promise.all([
    isKvSynced(kv, gpCareerKey),
    isKvSynced(kv, sprintCareerKey, [legacySprintUpdatedKey(round)]),
    cron.statsSyncEnabled
      ? allStatsTemplatesSynced(kv, round, { isSprintWeekend: hasSprint, isFinalRound })
      : Promise.resolve(true),
    getGpPageSectionSyncState(kv, round),
    kv.get(careerStandingsRoundKey()),
  ]);
  return {
    gpCareerKey,
    sprintCareerKey,
    gpCareerTemplateSynced,
    sprintCareerTemplateSynced,
    statsTemplatesSynced,
    gpPageSectionState,
    standingsSourceRound,
  };
}

function anyDriverRelevantSessionReady(timing: RoundTiming): boolean {
  return (
    timing.isBackgroundTime ||
    timing.isQualiConcluded ||
    timing.isSprintQualiConcluded ||
    timing.isSprintConcluded ||
    timing.isRaceConcluded ||
    timing.isFp1Concluded ||
    timing.isFp2Concluded ||
    timing.isFp3Concluded
  );
}

interface RoundNeeds {
  needGpPage: boolean;
  needQuali: boolean;
  needSprintQuali: boolean;
  needGpResults: boolean;
  needSprintResults: boolean;
  needStandings: boolean;
  needDrivers: boolean;
}

function needsGpCareerSync(cron: CronContext, timing: RoundTiming, synced: boolean): boolean {
  return timing.isRaceConcluded && (!synced || cron.stintReprocessPending);
}

function needsSprintCareerSync(
  cron: CronContext,
  hasSprint: boolean,
  timing: RoundTiming,
  synced: boolean,
): boolean {
  return hasSprint && timing.isSprintConcluded && (!synced || cron.sprintFormatReprocessPending);
}

function needsStatsSync(cron: CronContext, timing: RoundTiming, synced: boolean): boolean {
  return !cron.careerReprocessOnly && cron.statsSyncEnabled && timing.isRaceConcluded && !synced;
}

interface PageRepairInput {
  timing: RoundTiming;
  careerStandingsBehind: boolean;
  allowContentRepair: boolean;
  allowQualiTimesRepair: boolean;
}

function needsPageRepair({
  timing,
  careerStandingsBehind,
  allowContentRepair,
  allowQualiTimesRepair,
}: PageRepairInput): boolean {
  return (
    (allowQualiTimesRepair && timing.isQualiConcluded) ||
    allowContentRepair ||
    careerStandingsBehind
  );
}

function hasPendingPageWork(args: {
  cron: CronContext;
  gpPageFullySynced: boolean;
  timing: RoundTiming;
  careerStandingsBehind: boolean;
  allowContentRepair: boolean;
  allowQualiTimesRepair: boolean;
}): boolean {
  if (args.cron.careerReprocessOnly) return false;
  if (!args.gpPageFullySynced) return true;
  return needsPageRepair(args);
}

interface PageStandingsNeedInput {
  timing: RoundTiming;
  needSprintQuali: boolean;
  needQuali: boolean;
}

function shouldFetchPageStandings({
  timing,
  needSprintQuali,
  needQuali,
}: PageStandingsNeedInput): boolean {
  if (timing.isRaceConcluded || timing.isBackgroundTime) return true;
  return needSprintQuali || needQuali;
}

interface RoundFetchFlagsInput {
  timing: RoundTiming;
  hasSprint: boolean;
  needGpPage: boolean;
  needGpCareer: boolean;
  needStats: boolean;
  needSprint: boolean;
  careerStandingsBehind: boolean;
}

function anyTrue(flags: boolean[]): boolean {
  return flags.some(Boolean);
}

interface PageSessionNeedInput {
  needGpPage: boolean;
  sessionConcluded: boolean;
}

function pageSessionNeed({ needGpPage, sessionConcluded }: PageSessionNeedInput): boolean {
  return needGpPage && sessionConcluded;
}

function buildRoundFetchFlags(input: RoundFetchFlagsInput): RoundNeeds {
  const { timing, needGpPage } = input;
  const needSprintQuali = pageSessionNeed({
    needGpPage,
    sessionConcluded: input.hasSprint && timing.isSprintQualiConcluded,
  });
  const needQuali = pageSessionNeed({ needGpPage, sessionConcluded: timing.isQualiConcluded });
  const needPageStandings = pageSessionNeed({
    needGpPage,
    sessionConcluded: shouldFetchPageStandings({ timing, needSprintQuali, needQuali }),
  });
  return {
    needGpPage,
    needQuali,
    needSprintQuali,
    needGpResults: anyTrue([
      input.needGpCareer,
      input.needStats,
      pageSessionNeed({ needGpPage, sessionConcluded: timing.isRaceConcluded }),
      input.careerStandingsBehind,
    ]),
    needSprintResults: anyTrue([
      input.needSprint,
      pageSessionNeed({ needGpPage, sessionConcluded: timing.isSprintConcluded }),
    ]),
    needStandings: needPageStandings || input.careerStandingsBehind,
    needDrivers: pageSessionNeed({
      needGpPage,
      sessionConcluded: anyDriverRelevantSessionReady(timing),
    }),
  };
}

function computeRoundNeeds(args: {
  cron: CronContext;
  hasSprint: boolean;
  timing: RoundTiming;
  flags: Awaited<ReturnType<typeof loadRoundKvFlags>>;
  gpPageFullySynced: boolean;
  careerStandingsBehind: boolean;
  allowContentRepair: boolean;
  allowQualiTimesRepair: boolean;
}): RoundNeeds {
  const { cron, hasSprint, timing, flags, careerStandingsBehind } = args;
  return buildRoundFetchFlags({
    timing,
    hasSprint,
    needGpPage: hasPendingPageWork(args),
    needGpCareer: needsGpCareerSync(cron, timing, flags.gpCareerTemplateSynced),
    needStats: needsStatsSync(cron, timing, flags.statsTemplatesSynced),
    needSprint: needsSprintCareerSync(cron, hasSprint, timing, flags.sprintCareerTemplateSynced),
    careerStandingsBehind,
  });
}

interface RepairWindowsInput {
  now: Date;
  timing: RoundTiming;
  round: number;
  latestConcluded: number;
}

function computeRepairWindows({ now, timing, round, latestConcluded }: RepairWindowsInput) {
  const withinContentWindow = now < new Date(timing.raceEndTime.getTime() + 7 * ONE_DAY_MS);
  return {
    allowContentRepair: withinContentWindow && timing.isRaceConcluded && round === latestConcluded,
    allowQualiTimesRepair: now < new Date(timing.raceEndTime.getTime() + 48 * ONE_HOUR_MS),
  };
}

async function loadRoundSyncState(cron: CronContext, race: any): Promise<RoundSyncState> {
  const round = parseInt(race.round, 10);
  const hasSprint = Boolean(race.Sprint);
  const isFinalRound = round === cron.schedule.length;
  const timing = computeRoundTiming(race, cron.now);
  const flags = await loadRoundKvFlags({ cron, round, hasSprint, isFinalRound });
  const gpPageFullySynced = allRequiredGpPageSectionsSynced(flags.gpPageSectionState, {
    hasSprint,
    ...timing,
  });
  const latestConcluded = cron.apiCtx.latestConcludedRound ?? 0;
  const careerStandingsBehind = isCareerStandingsBehind({
    isRaceConcluded: timing.isRaceConcluded,
    round,
    latestConcludedRound: latestConcluded,
    standingsSourceRound: flags.standingsSourceRound,
  });
  const repairs = computeRepairWindows({ now: cron.now, timing, round, latestConcluded });
  const needs = computeRoundNeeds({
    cron,
    hasSprint,
    timing,
    flags,
    gpPageFullySynced,
    careerStandingsBehind,
    ...repairs,
  });

  return {
    round,
    race,
    raceName: race.raceName,
    timing,
    isFinalRound,
    gpCareerKey: flags.gpCareerKey,
    sprintCareerKey: flags.sprintCareerKey,
    gpCareerTemplateSynced: flags.gpCareerTemplateSynced,
    sprintCareerTemplateSynced: flags.sprintCareerTemplateSynced,
    statsTemplatesSynced: flags.statsTemplatesSynced,
    gpPageSectionState: flags.gpPageSectionState,
    gpPageFullySynced,
    careerStandingsBehind,
    latestConcluded,
    ...repairs,
    ...needs,
  };
}

function isSprintTemplateHandled(cron: CronContext, state: RoundSyncState): boolean {
  if (!state.race.Sprint || !state.timing.isSprintConcluded) return true;
  return state.sprintCareerTemplateSynced && !cron.sprintFormatReprocessPending;
}

function isGpCareerTemplateHandled(cron: CronContext, state: RoundSyncState): boolean {
  return (
    !state.timing.isRaceConcluded || (state.gpCareerTemplateSynced && !cron.stintReprocessPending)
  );
}

function shouldSkipRoundCompletely(cron: CronContext, state: RoundSyncState): boolean {
  const statsHandled = !state.timing.isRaceConcluded || state.statsTemplatesSynced;
  const fullySynced =
    isGpCareerTemplateHandled(cron, state) &&
    isSprintTemplateHandled(cron, state) &&
    statsHandled &&
    state.gpPageFullySynced &&
    !state.careerStandingsBehind;
  return fullySynced && !state.allowQualiTimesRepair && !state.allowContentRepair;
}

async function fetchRoundDataIfNeeded(
  cron: CronContext,
  state: RoundSyncState,
): Promise<RoundData> {
  const needsAny =
    state.needQuali ||
    state.needGpResults ||
    state.needSprintResults ||
    state.needStandings ||
    state.needDrivers ||
    state.needSprintQuali;
  if (!needsAny) return emptyRoundData();
  return fetchRoundJolpicaData(
    ACTIVE_SEASON,
    state.round,
    {
      needQuali: state.needQuali,
      needGpResults: state.needGpResults,
      needSprintResults: state.needSprintResults,
      needStandings: state.needStandings,
      needDrivers: state.needDrivers,
      hasSprint: !!state.race.Sprint,
      needSprintQuali: state.needSprintQuali,
      race: state.race,
    },
    cron.apiCtx,
  );
}

async function maybeSyncCareerStandingsAfterGp(
  cron: CronContext,
  state: RoundSyncState,
  data: RoundData,
  gpTemplateUpdated: boolean,
): Promise<void> {
  if (cron.careerReprocessOnly) return;
  const shouldSync = shouldSyncCareerStandingsForRound({
    round: state.round,
    latestConcludedRound: state.latestConcluded,
    gpTemplateUpdated,
    careerStandingsBehind: state.careerStandingsBehind,
    allowContentRepair: state.allowContentRepair,
  });
  if (!shouldSync) return;
  if (gpTemplateUpdated || state.careerStandingsBehind) {
    await invalidateSeasonStandingsCache(ACTIVE_SEASON, cron.apiCtx);
    await clearCareerStandingsSynced(cron.env.F1_WIKI_STATE);
  }
  await syncCareerStandingsTemplates(cron.env, cron.getSession, cron.apiCtx, {
    expectedRound: state.round,
    driverStandings: data.currentDrivers.length > 0 ? data.currentDrivers : undefined,
    constructorStandings:
      data.currentConstructors.length > 0 ? data.currentConstructors : undefined,
    teamDriversRegistry: cron.teamDriversRegistry,
  }).catch((e: any) =>
    console.error(`Failed to sync Career standings templates for round ${state.round}:`, e.message),
  );
}

interface TemplateEditDecisionOpts {
  current: string;
  expected: string;
  changed: boolean;
  alreadySynced: boolean;
  reprocessPending: boolean;
  extraUpgrade: boolean;
}

function canEditTemplate(placeholder: boolean, opts: TemplateEditDecisionOpts): boolean {
  return placeholder || opts.alreadySynced || opts.reprocessPending || opts.extraUpgrade;
}

function needsTemplateEdit(placeholder: boolean, opts: TemplateEditDecisionOpts): boolean {
  return placeholder || opts.changed || opts.reprocessPending || opts.extraUpgrade;
}

function evaluateTemplateEditDecision(opts: TemplateEditDecisionOpts): {
  shouldEdit: boolean;
  treatAsUpdated: boolean;
} {
  if (opts.current.trim() === opts.expected.trim())
    return { shouldEdit: false, treatAsUpdated: false };
  const placeholder = isPlaceholder({ wikitext: opts.current });
  const canEdit = canEditTemplate(placeholder, opts);
  if (canEdit && needsTemplateEdit(placeholder, opts))
    return { shouldEdit: true, treatAsUpdated: true };
  return { shouldEdit: false, treatAsUpdated: !canEdit };
}

async function fetchTemplateWikitext(cron: CronContext, title: string): Promise<string> {
  const pageInfo = await getPageContent(
    cron.domain,
    title,
    undefined,
    cron.apiEndpoint,
    cron.proxySecret,
    cron.env.F1_WIKI_STATE,
  ).catch(() => ({ exists: false, content: '' }));
  return pageInfo.exists ? pageInfo.content : '';
}

async function syncGpCareerTemplate(
  cron: CronContext,
  state: RoundSyncState,
  data: RoundData,
): Promise<void> {
  if (!state.timing.isRaceConcluded || data.gpResults.length === 0) return;
  const gpTitle = `Template:Career Results/${ACTIVE_SEASON} ${state.raceName}`;
  const current = await fetchTemplateWikitext(cron, gpTitle);
  const generated = generateStintAwareWikiResultsText(
    data.gpResults,
    cron.teamDriversRegistry,
    extractTestDriversFromCareerResults(current),
    false,
  );
  const { wikitext: expected, changed } = mergeCareerResultsGpTemplate(current, generated);
  const decision = evaluateTemplateEditDecision({
    current,
    expected,
    changed,
    alreadySynced: state.gpCareerTemplateSynced,
    reprocessPending: cron.stintReprocessPending,
    extraUpgrade: gpTemplateNeedsStintAliasUpgrade(current, generated),
  });
  if (decision.shouldEdit) {
    const summary = cron.stintReprocessPending
      ? 'Automated stint-alias career results update'
      : 'Automated merged career results update from Jolpi API';
    await editPage(
      cron.domain,
      await cron.getSession(),
      gpTitle,
      expected,
      summary,
      cron.apiEndpoint,
    );
  }
  await markKvSynced(cron.env.F1_WIKI_STATE, state.gpCareerKey);
  await maybeSyncCareerStandingsAfterGp(cron, state, data, decision.treatAsUpdated);
}

function canSyncSprintCareerTemplate(state: RoundSyncState, data: RoundData): boolean {
  return Boolean(
    state.race.Sprint && state.timing.isSprintConcluded && data.sprintResults.length > 0,
  );
}

async function syncSprintCareerTemplate(
  cron: CronContext,
  state: RoundSyncState,
  data: RoundData,
): Promise<void> {
  if (!canSyncSprintCareerTemplate(state, data)) return;
  const sprintTitle = `Template:Career Results/${ACTIVE_SEASON} ${state.raceName.replace('Grand Prix', 'Sprint')}`;
  const current = await fetchTemplateWikitext(cron, sprintTitle);
  const generated = generateStintAwareWikiResultsText(
    data.sprintResults,
    cron.teamDriversRegistry,
    [],
    true,
  );
  const { wikitext: expected, changed } = mergeCareerResultsGpTemplate(current, generated);
  const decision = evaluateTemplateEditDecision({
    current,
    expected,
    changed,
    alreadySynced: state.sprintCareerTemplateSynced,
    reprocessPending: cron.sprintFormatReprocessPending,
    extraUpgrade: sprintTemplateNeedsPositionFormatFix(current),
  });
  if (decision.shouldEdit) {
    const summary = cron.sprintFormatReprocessPending
      ? 'Automated sprint career results position-format fix'
      : 'Automated Sprint results update from Jolpi API';
    await editPage(
      cron.domain,
      await cron.getSession(),
      sprintTitle,
      expected,
      summary,
      cron.apiEndpoint,
    );
  }
  await markKvSynced(cron.env.F1_WIKI_STATE, state.sprintCareerKey);
}

function shouldSyncRoundStats(cron: CronContext, state: RoundSyncState, data: RoundData): boolean {
  return (
    !cron.careerReprocessOnly &&
    cron.statsSyncEnabled &&
    state.timing.isRaceConcluded &&
    data.gpResults.length > 0
  );
}

async function runRoundSync(cron: CronContext, race: any): Promise<void> {
  const state = await loadRoundSyncState(cron, race);
  if (shouldSkipRoundCompletely(cron, state)) {
    console.log(
      `Round ${state.round} (${state.raceName}) fully synced in KV. Skipping all Jolpica fetches.`,
    );
    return;
  }
  const data = await fetchRoundDataIfNeeded(cron, state);
  await syncGpCareerTemplate(cron, state, data);
  await syncSprintCareerTemplate(cron, state, data);
  if (shouldSyncRoundStats(cron, state, data)) {
    await syncStatsTemplates({
      env: cron.env,
      getSession: cron.getSession,
      round: state.round,
      isSprintWeekend: !!race.Sprint,
      isFinalRound: state.isFinalRound,
      apiCtx: cron.apiCtx,
      schedule: cron.schedule,
      prefetchedGpResults: data.gpResults,
    });
  }
  await syncGpPageForRound(cron, state, data).catch((e: any) =>
    console.error(`Error updating GP page sections for round ${state.round}:`, e.message),
  );
}

async function runSafeNewsAndLatestSync(
  cron: CronContext,
  label: string,
  fn: () => Promise<void>,
): Promise<void> {
  await fn().catch((e: any) => console.error(`Failed to ${label}:`, e.message));
  setActiveSeasonSchedule(cron.apiCtx, cron.schedule);
}

function shouldSendDailySummaryEmail(env: any, isHighFrequency: boolean): boolean {
  return !isHighFrequency && Boolean(env.F1_WIKI_STATE) && Boolean(env.RESEND_API_KEY);
}

async function runGlobalCronTasks(
  cron: CronContext,
  isHighFrequency: boolean,
  activeWeekendRace: any,
): Promise<void> {
  if (shouldSendDailySummaryEmail(cron.env, isHighFrequency)) {
    await checkAndSendDailySummary(cron.env).catch((e: any) =>
      console.error('Daily summary email check failed:', e.message),
    );
  }
  if (cron.careerReprocessOnly) return;
  await flushPendingWikiEdits(cron.env, cron.domain, cron.apiEndpoint, cron.getSession).catch(
    (e: any) => console.error('Failed to flush pending wiki edits:', e.message),
  );
  if (!isHighFrequency) {
    await runSafeNewsAndLatestSync(cron, 'sync latest news/events template', () =>
      syncLatestNewsEvents(cron.env, cron.getSession, cron.schedule, cron.apiCtx),
    );
  }
  if (!isHighFrequency || activeWeekendRace) {
    await runSafeNewsAndLatestSync(cron, 'sync Latest_Data template', () =>
      syncLatestDataTemplate(cron.env, cron.getSession, cron.schedule, cron.apiCtx),
    );
  }
}

interface ReprocessCompletionInput {
  env: any;
  stintPending: boolean;
  sprintPending: boolean;
}

async function markReprocessFlagsComplete({
  env,
  stintPending,
  sprintPending,
}: ReprocessCompletionInput): Promise<void> {
  if (!env.F1_WIKI_STATE) return;
  if (stintPending) await markCareerStintReprocessComplete(env.F1_WIKI_STATE);
  if (sprintPending) await markSprintCareerFormatReprocessComplete(env.F1_WIKI_STATE);
}

function createLazyWikiSessionGetter(env: any, domain: string): () => Promise<any> {
  let session: any = null;
  return async () => {
    if (!session) {
      session = await loginToWiki({
        domain,
        username: env.WIKI_BOT_USERNAME,
        botPassword: env.WIKI_BOT_PASSWORD,
        apiEndpoint: env.WIKI_API_ENDPOINT,
        proxySecret: env.PROXY_SECRET,
        kvState: env.F1_WIKI_STATE,
      });
    }
    return session;
  };
}

async function loadReprocessFlags(
  kv: any,
): Promise<{ stintReprocessPending: boolean; sprintFormatReprocessPending: boolean }> {
  if (!kv) return { stintReprocessPending: false, sprintFormatReprocessPending: false };
  return {
    stintReprocessPending: !(await isCareerStintReprocessComplete(kv)),
    sprintFormatReprocessPending: !(await isSprintCareerFormatReprocessComplete(kv)),
  };
}

function shouldSkipHighFrequencyRun(
  cronTrigger: string,
  now: Date,
  activeWeekendRace: any,
): boolean {
  if (cronTrigger !== '*/21 * * * *') return false;
  return now.getUTCMinutes() === 0 || !activeWeekendRace;
}

function hasBotCredentials(env: any): boolean {
  return Boolean(env.WIKI_BOT_USERNAME) && Boolean(env.WIKI_BOT_PASSWORD);
}

export async function executeScheduledSync(
  env: any,
  apiCtx: F1ApiContext,
  cronTrigger: string,
): Promise<void> {
  if (!hasBotCredentials(env)) return;
  const now = new Date();
  const isHighFrequency = cronTrigger === '*/21 * * * *';
  if (isHighFrequency && now.getUTCMinutes() === 0) return;

  const schedule = await getSchedule(ACTIVE_SEASON, apiCtx);
  const activeWeekendRace = findActiveWeekendRace(schedule, now);
  if (shouldSkipHighFrequencyRun(cronTrigger, now, activeWeekendRace)) return;

  const reprocess = await loadReprocessFlags(env.F1_WIKI_STATE);
  const domain = env.DEFAULT_WIKI_DOMAIN || 'f1.fandom.com';
  const cron: CronContext = {
    env,
    domain,
    apiEndpoint: env.WIKI_API_ENDPOINT,
    proxySecret: env.PROXY_SECRET,
    apiCtx,
    schedule,
    now,
    statsSyncEnabled: isStatsSyncEnabled(env),
    ...reprocess,
    careerReprocessOnly: reprocess.stintReprocessPending || reprocess.sprintFormatReprocessPending,
    teamDriversRegistry: null,
    getSession: createLazyWikiSessionGetter(env, domain),
  };

  await runGlobalCronTasks(cron, isHighFrequency, activeWeekendRace);
  cron.teamDriversRegistry = await loadTeamDriversRegistry(cron);
  for (const race of selectRacesToProcess(schedule, now, cron.careerReprocessOnly)) {
    await runRoundSync(cron, race);
  }
  await markReprocessFlagsComplete({
    env,
    stintPending: reprocess.stintReprocessPending,
    sprintPending: reprocess.sprintFormatReprocessPending,
  });
  console.log(
    `Scheduled sync completed successfully! Jolpica API calls this run: ${apiCtx.apiCallCount}`,
  );
}
