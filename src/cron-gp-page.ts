import {
  fetchFiaEntryListText,
  fetchOfficialRaceName,
  getDriversForRaceWithFallback,
  getF1RacingKey,
  getPracticeSessionWithFallback,
  hasQualifyingSessionTimes,
  PracticeSessionData,
} from './f1-api';
import { isDriverListedInFiaPdf } from './fia-pdf-parser';
import {
  buildRaceDriverKeys,
  buildTestDriverNameKeys,
  detectTestDriversFromFp1,
  detectTestDriversFromJolpica,
  generateBlankGPWikitext,
  generateGridWikitext,
  generatePracticeWikitext,
  generateQualifyingWikitext,
  generateRaceWikitext,
  generateSprintQualifyingWikitext,
  generateStandingsWikitext,
  getNationalityCode,
  getTeamTemplate,
  isKnownTestDriver,
  isRaceDriver,
  isWeakTestDriverList,
  qualifyingWikitextHasLapTimes,
  resolveTestDriversForRace,
  shouldSkipDegradedPracticeOverwrite,
  updateEntryListTableIfNeeded,
} from './wikitext-generator';
import type { TestDriverEntry } from './wikitext-generator';
import {
  editPageWithRetry,
  getPageContent,
  getSectionContent,
  isSectionEmptyOrPlaceholder,
  replaceSectionWikitext,
} from './wiki';
import { appendKvWarning, generatePromptContext, generateReportForSection } from './llm-reporter';
import { extractBackgroundTemplates, pageContainsHeader } from './wikitext-parse';
import { gpPageSectionKey, GpPageSection, markKvSynced } from './sync-kv';
import { loadPendingWikiEdit } from './kv-ops';
import {
  findBestHeader,
  findInfoboxRange,
  getInfoboxParameterValue,
  isInfoboxParameterEmpty,
  isInfoboxSyncComplete,
  updateParameterInInfobox,
} from './infobox-helpers';
import { ACTIVE_SEASON } from './latest-data-sync';
import {
  loadCachedTestDrivers,
  mergeTestDriverCaches,
  saveCachedTestDrivers,
  syncCareerResultsTestDrivers,
} from './stats-career-sync';
import { CronContext, GpPageBuildState, RoundData, RoundSyncState } from './cron-types';

function queueSection(page: GpPageBuildState, section: GpPageSection): void {
  if (!page.pendingSections.includes(section)) page.pendingSections.push(section);
}

async function markSectionImmediate(page: GpPageBuildState, section: GpPageSection): Promise<void> {
  page.state.gpPageSectionState[section] = true;
  await markKvSynced(page.cron.env.F1_WIKI_STATE, gpPageSectionKey(page.state.round, section));
}

function replaceAndTrackSection(
  page: GpPageBuildState,
  header: string,
  newBody: string,
  changeLabel: string,
): boolean {
  const next = replaceSectionWikitext(page.updatedContent, header, newBody);
  if (next === page.updatedContent) return false;
  page.updatedContent = next;
  page.changes.push(changeLabel);
  return true;
}

function needsFiaEntryListPdf(drivers: any[]): boolean {
  const jolpicaTds = detectTestDriversFromJolpica(drivers);
  if (jolpicaTds.length === 0) return true;
  return jolpicaTds.some((td) => !td.number || td.flag === '{{FIA}}' || !td.constructorId);
}

async function fetchPdfIfNeeded(page: GpPageBuildState): Promise<string | null> {
  if (page.pdfLoaded) return page.pdfText;
  page.pdfLoaded = true;
  if (!needsFiaEntryListPdf(page.data.drivers)) return null;
  try {
    page.pdfText = await fetchFiaEntryListText(ACTIVE_SEASON, page.state.raceName);
  } catch (e: any) {
    console.error(`Error parsing FIA entry list PDF: ${e.message}`);
  }
  return page.pdfText;
}

async function ensureDriversLoaded(page: GpPageBuildState): Promise<void> {
  if (page.data.drivers.length === 0) {
    page.data.drivers = await getDriversForRaceWithFallback(
      ACTIVE_SEASON,
      page.state.round,
      page.cron.apiCtx,
    );
  }
}

async function syncCareerTestDriversForPage(
  page: GpPageBuildState,
  testDrivers: TestDriverEntry[],
): Promise<void> {
  await syncCareerResultsTestDrivers({
    year: ACTIVE_SEASON,
    raceName: page.state.raceName,
    testDrivers,
    domain: page.cron.domain,
    apiEndpoint: page.cron.apiEndpoint,
    proxySecret: page.cron.proxySecret,
    kvState: page.cron.env.F1_WIKI_STATE,
    getSession: page.cron.getSession,
  });
}

async function syncEntryListSection(page: GpPageBuildState): Promise<void> {
  if (page.isNewPage) {
    queueSection(page, 'entry_list');
    return;
  }
  if (!page.state.needDrivers || page.state.gpPageSectionState.entry_list) return;

  await ensureDriversLoaded(page);
  const pdfText = await fetchPdfIfNeeded(page);
  const resolved = resolveTestDriversForRace(page.data.drivers, { pdfText });
  const tdsToApply = isWeakTestDriverList(resolved) ? [] : resolved;
  const update = updateEntryListTableIfNeeded(page.updatedContent, page.data.drivers, tdsToApply);
  if (update.changed) {
    page.updatedContent = update.updatedWikitext;
    page.changes.push('Entry List');
  }
  if (tdsToApply.length > 0) {
    await saveCachedTestDrivers(page.cron.env.F1_WIKI_STATE, page.state.round, tdsToApply);
    await syncCareerTestDriversForPage(page, tdsToApply);
  }
  if (page.changes.includes('Entry List')) queueSection(page, 'entry_list');
  else await markSectionImmediate(page, 'entry_list');
}

interface FilterSessionArgs {
  sessionData: Record<string, PracticeSessionData> | null;
  raceDriverKeys: Set<string>;
  testDriverKeys: Set<string>;
  pdfText: string | null;
  drivers: any[];
}

function isAllowedPracticeDriver(name: string, args: FilterSessionArgs): boolean {
  if (isRaceDriver(name, args.raceDriverKeys)) return true;
  if (isKnownTestDriver(name, args.testDriverKeys)) return true;
  return Boolean(args.pdfText && isDriverListedInFiaPdf(name, args.pdfText, args.drivers));
}

function filterSessionTestDrivers(args: FilterSessionArgs): void {
  if (!args.sessionData) return;
  for (const name of Object.keys(args.sessionData)) {
    if (!isAllowedPracticeDriver(name, args)) delete args.sessionData[name];
  }
}

function hasEntries(data: Record<string, PracticeSessionData> | null): boolean {
  return Boolean(data && Object.keys(data).length > 0);
}

interface PracticeFetchBundle {
  fp1: Record<string, PracticeSessionData> | null;
  fp2: Record<string, PracticeSessionData> | null;
  fp3: Record<string, PracticeSessionData> | null;
  usedF1comFallback: boolean;
  rawHadGluedTlas: boolean;
  needFp1: boolean;
  needFp2: boolean;
  needFp3: boolean;
}

function computePracticeNeeds(state: RoundSyncState) {
  const needFp1 = state.needGpPage && state.timing.isFp1Concluded;
  const nonSprint = !state.race.Sprint;
  return {
    needFp1,
    needFp2: state.needGpPage && nonSprint && state.timing.isFp2Concluded,
    needFp3: state.needGpPage && nonSprint && state.timing.isFp3Concluded,
  };
}

async function fetchSinglePracticeForPage(
  page: GpPageBuildState,
  session: 1 | 2 | 3,
  needed: boolean,
) {
  if (!needed) return null;
  return getPracticeSessionWithFallback(
    ACTIVE_SEASON,
    page.state.round,
    page.state.raceName,
    page.state.race,
    session,
    page.data.drivers,
    page.cron.apiCtx,
  ).catch(() => null);
}

function hasAnyPracticeNeed(needs: {
  needFp1: boolean;
  needFp2: boolean;
  needFp3: boolean;
}): boolean {
  return needs.needFp1 || needs.needFp2 || needs.needFp3;
}

async function fetchPracticeBundle(page: GpPageBuildState): Promise<PracticeFetchBundle | null> {
  const needs = computePracticeNeeds(page.state);
  if (!hasAnyPracticeNeed(needs)) return null;

  await ensureDriversLoaded(page);
  const fetches = await Promise.all([
    fetchSinglePracticeForPage(page, 1, needs.needFp1),
    fetchSinglePracticeForPage(page, 2, needs.needFp2),
    fetchSinglePracticeForPage(page, 3, needs.needFp3),
  ]);
  return {
    fp1: fetches[0]?.data ?? null,
    fp2: fetches[1]?.data ?? null,
    fp3: fetches[2]?.data ?? null,
    usedF1comFallback: fetches.some((f) => f?.source === 'f1com'),
    rawHadGluedTlas: fetches.some((f) => f?.rawHadGluedTlas),
    ...needs,
  };
}

async function resolveAndFilterPracticeDrivers(
  page: GpPageBuildState,
  bundle: PracticeFetchBundle,
): Promise<{ pdfText: string | null; testDrivers: TestDriverEntry[] }> {
  const pdfText = await fetchPdfIfNeeded(page);
  const fp1Detected = detectTestDriversFromFp1(page.data.drivers, bundle.fp1, pdfText);
  const cached = await loadCachedTestDrivers(page.cron.env.F1_WIKI_STATE, page.state.round);
  const testDrivers = mergeTestDriverCaches(
    resolveTestDriversForRace(page.data.drivers, { pdfText, fp1: bundle.fp1 }),
    cached,
  );
  if (testDrivers.length > 0 && !isWeakTestDriverList(testDrivers)) {
    await saveCachedTestDrivers(page.cron.env.F1_WIKI_STATE, page.state.round, testDrivers);
  }
  const common = {
    raceDriverKeys: buildRaceDriverKeys(page.data.drivers),
    testDriverKeys: buildTestDriverNameKeys([...testDrivers, ...fp1Detected]),
    pdfText,
    drivers: page.data.drivers,
  };
  filterSessionTestDrivers({ sessionData: bundle.fp1, ...common });
  filterSessionTestDrivers({ sessionData: bundle.fp2, ...common });
  filterSessionTestDrivers({ sessionData: bundle.fp3, ...common });
  return { pdfText, testDrivers };
}

function shouldMarkPracticeFlag(
  page: GpPageBuildState,
  needed: boolean,
  data: Record<string, PracticeSessionData> | null,
  sec: GpPageSection,
): boolean {
  if (!needed || !hasEntries(data)) return false;
  return !page.state.gpPageSectionState[sec];
}

async function markPracticeSessionFlags(
  page: GpPageBuildState,
  bundle: PracticeFetchBundle,
  changed: boolean,
): Promise<void> {
  const flags: Array<[boolean, Record<string, PracticeSessionData> | null, GpPageSection]> = [
    [bundle.needFp1, bundle.fp1, 'practice_results_fp1'],
    [bundle.needFp2, bundle.fp2, 'practice_results_fp2'],
    [bundle.needFp3, bundle.fp3, 'practice_results_fp3'],
  ];
  for (const [needed, data, sec] of flags) {
    if (!shouldMarkPracticeFlag(page, needed, data, sec)) continue;
    if (changed || page.changes.length > 0) queueSection(page, sec);
    else await markSectionImmediate(page, sec);
  }
}

async function applyPracticeResultsTable(
  page: GpPageBuildState,
  bundle: PracticeFetchBundle,
  pdfText: string | null,
  testDrivers: TestDriverEntry[],
): Promise<void> {
  const hasAny = hasEntries(bundle.fp1) || hasEntries(bundle.fp2) || hasEntries(bundle.fp3);
  if (!hasAny) return;
  const quali = page.data.qualiResults.length > 0 ? page.data.qualiResults : null;
  const wikitext = generatePracticeWikitext({
    drivers: page.data.drivers,
    qualiResults: quali,
    fp1: bundle.fp1,
    fp2: bundle.fp2,
    fp3: bundle.fp3,
    options: { hasSprint: !!page.state.race.Sprint, pdfText, testDrivers },
  });
  const skip = shouldSkipDegradedPracticeOverwrite(page.updatedContent, wikitext, {
    usedF1comFallback: bundle.usedF1comFallback,
    rawHadGluedTlas: bundle.rawHadGluedTlas,
  });
  if (skip) return;

  const header = findBestHeader({
    fullText: page.updatedContent,
    options: ['=== Practice Results ===', '==== Practice Results ====', '===Practice Results==='],
    defaultHeader: '=== Practice Results ===',
  });
  const changed = replaceAndTrackSection(page, header, wikitext, 'Practice Results');
  await markPracticeSessionFlags(page, bundle, changed);
}

function canMergeFp1TestDrivers(
  bundle: PracticeFetchBundle,
  testDrivers: TestDriverEntry[],
): boolean {
  return (
    bundle.needFp1 &&
    hasEntries(bundle.fp1) &&
    testDrivers.length > 0 &&
    !isWeakTestDriverList(testDrivers)
  );
}

async function warnMissingTestDriverFlags(
  page: GpPageBuildState,
  testDrivers: TestDriverEntry[],
): Promise<void> {
  for (const td of testDrivers) {
    if (td.flag && td.flag !== '{{FIA}}') continue;
    await appendKvWarning(
      page.cron.env.F1_WIKI_STATE,
      'missing_test_driver_flags',
      `Unknown nationality for test driver ${td.name} (Round ${page.state.round} ${page.state.raceName})`,
    );
  }
}

async function mergeFp1TestDriversIntoEntryList(
  page: GpPageBuildState,
  bundle: PracticeFetchBundle,
  testDrivers: TestDriverEntry[],
): Promise<void> {
  if (!canMergeFp1TestDrivers(bundle, testDrivers)) return;
  await warnMissingTestDriverFlags(page, testDrivers);
  const update = updateEntryListTableIfNeeded(page.updatedContent, page.data.drivers, testDrivers);
  if (update.changed) {
    page.updatedContent = update.updatedWikitext;
    page.changes.push('Entry List (Test Drivers)');
    queueSection(page, 'entry_list');
  }
  await syncCareerTestDriversForPage(page, testDrivers);
}

interface ReportSectionCandidate {
  header: string;
  title: string;
  section: GpPageSection;
  sessionName?: string;
}

async function filterEmptyReportSections(
  page: GpPageBuildState,
  candidates: ReportSectionCandidate[],
): Promise<ReportSectionCandidate[]> {
  const needed: ReportSectionCandidate[] = [];
  for (const sec of candidates) {
    if (!isSectionEmptyOrPlaceholder(getSectionContent(page.updatedContent, sec.header))) {
      if (!page.state.gpPageSectionState[sec.section])
        await markSectionImmediate(page, sec.section);
      continue;
    }
    page.state.gpPageSectionState[sec.section] = false;
    needed.push(sec);
  }
  return needed;
}

async function generateSingleSectionReport(
  page: GpPageBuildState,
  sec: ReportSectionCandidate,
  promptContext: string,
): Promise<{ sec: ReportSectionCandidate; text: string | null }> {
  try {
    const opts = sec.sessionName
      ? { year: ACTIVE_SEASON, racingKey: page.racingKey, sessionName: sec.sessionName }
      : undefined;
    const text = await generateReportForSection(page.cron.env, sec.title, promptContext, opts);
    return { sec, text };
  } catch (err: any) {
    console.error(`Failed to generate report for ${sec.title}:`, err.message);
    return { sec, text: null };
  }
}

async function generateParallelReports(
  page: GpPageBuildState,
  sections: ReportSectionCandidate[],
  promptContext: string,
  transform?: (title: string, header: string, text: string) => string,
): Promise<void> {
  if (sections.length === 0) return;
  const reports = await Promise.all(
    sections.map((sec) => generateSingleSectionReport(page, sec, promptContext)),
  );
  for (const { sec, text } of reports) {
    if (!text || text.length <= 10) continue;
    const body = transform ? transform(sec.title, sec.header, text) : text;
    if (replaceAndTrackSection(page, sec.header, body, `${sec.title} Report`)) {
      queueSection(page, sec.section);
    }
  }
}

async function syncPracticeSections(page: GpPageBuildState): Promise<void> {
  const bundle = await fetchPracticeBundle(page);
  if (!bundle) return;
  const { pdfText, testDrivers } = await resolveAndFilterPracticeDrivers(page, bundle);
  await applyPracticeResultsTable(page, bundle, pdfText, testDrivers);
  await mergeFp1TestDriversIntoEntryList(page, bundle, testDrivers);

  const candidates = [
    {
      header: '=== FP1 ===',
      title: 'FP1',
      section: 'fp1_report' as GpPageSection,
      sessionName: 'FP1',
      active: bundle.needFp1 && hasEntries(bundle.fp1),
    },
    {
      header: '=== FP2 ===',
      title: 'FP2',
      section: 'fp2_report' as GpPageSection,
      sessionName: 'FP2',
      active: bundle.needFp2 && hasEntries(bundle.fp2),
    },
    {
      header: '=== FP3 ===',
      title: 'FP3',
      section: 'fp3_report' as GpPageSection,
      sessionName: 'FP3',
      active: bundle.needFp3 && hasEntries(bundle.fp3),
    },
  ].filter((c) => c.active);
  const toGenerate = await filterEmptyReportSections(page, candidates);
  if (toGenerate.length === 0) return;

  const ctx = generatePromptContext({
    race: page.state.race,
    drivers: page.data.drivers,
    standings: {
      driverStandings: page.data.prevDrivers || [],
      constructorStandings: page.data.prevConstructors || [],
    },
    qualiResults: page.data.qualiResults,
    sprintResults: page.data.sprintResults,
    raceResults: page.data.gpResults,
    practiceResults: { fp1: bundle.fp1, fp2: bundle.fp2, fp3: bundle.fp3 },
    sprintQualiResults: page.data.sprintQualiResults,
  });
  await generateParallelReports(page, toGenerate, ctx);
}

function addQualiInfoboxUpdates(
  updates: Record<string, string>,
  state: RoundSyncState,
  data: RoundData,
): void {
  const pole =
    state.timing.isQualiConcluded && hasQualifyingSessionTimes(data.qualiResults)
      ? data.qualiResults[0]
      : null;
  if (pole) {
    updates.pole = `${pole.driver.givenName} ${pole.driver.familyName}`;
    updates.polenation = getNationalityCode(pole.driver.nationality);
    updates.poleteam = getTeamTemplate(pole.constructor.constructorId, pole.constructor.name);
    const poleTime = pole.Q3 || pole.Q2 || pole.Q1 || '';
    if (poleTime) updates.poletime = poleTime;
  }
}

function applySprintPodiumUpdates(updates: Record<string, string>, sprintResults: any[]): void {
  const podium: Array<[string, string]> = [
    ['1', 'sprintwinner'],
    ['2', 'sprintsecond'],
    ['3', 'sprintthird'],
  ];
  for (const [pos, key] of podium) {
    const r = sprintResults.find((x) => x.position === pos);
    if (r) updates[key] = `${r.driver.givenName} ${r.driver.familyName}`;
  }
  const pole = sprintResults.find((r) => r.grid === '1');
  if (pole) {
    updates.sprintpole = `${pole.driver.givenName} ${pole.driver.familyName}`;
    updates.sprintpoleteam = getTeamTemplate(pole.constructor.constructorId, pole.constructor.name);
  }
}

function applySprintPoleInfoboxUpdate(updates: Record<string, string>, sp: any): void {
  if (!sp) return;
  updates.sprintpole = `${sp.driver.givenName} ${sp.driver.familyName}`;
  updates.sprintpoleteam = getTeamTemplate(sp.constructor.constructorId, sp.constructor.name);
  const spTime = sp.Q3 || sp.Q2 || sp.Q1 || '';
  if (spTime) updates.sprintpoletime = spTime;
}

function addSprintInfoboxUpdates(
  updates: Record<string, string>,
  state: RoundSyncState,
  data: RoundData,
): void {
  if (!state.race.Sprint) return;
  if (state.timing.isSprintQualiConcluded) {
    applySprintPoleInfoboxUpdate(updates, data.sprintQualiResults[0]);
  }
  if (state.timing.isSprintConcluded && data.sprintResults.length > 0) {
    applySprintPodiumUpdates(updates, data.sprintResults);
  }
}

function addRaceInfoboxUpdates(
  updates: Record<string, string>,
  state: RoundSyncState,
  data: RoundData,
): void {
  if (!state.timing.isRaceConcluded || data.gpResults.length === 0) return;
  const podium: Array<[string, string]> = [
    ['1', 'winner'],
    ['2', 'second'],
    ['3', 'third'],
  ];
  for (const [pos, key] of podium) {
    const r = data.gpResults.find((x) => x.position === pos);
    if (!r) continue;
    updates[key] = `${r.driver.givenName} ${r.driver.familyName}`;
    updates[`${key}nation`] = getNationalityCode(r.driver.nationality);
    updates[`${key}team`] = getTeamTemplate(r.constructor.constructorId, r.constructor.name);
  }
  const fl = data.gpResults.find((r) => r.FastestLap?.rank === '1');
  if (fl?.FastestLap) {
    updates.fastestlapdriver = `${fl.driver.givenName} ${fl.driver.familyName}`;
    updates.fastestlapnation = getNationalityCode(fl.driver.nationality);
    updates.fastestlapteam = getTeamTemplate(fl.constructor.constructorId, fl.constructor.name);
    updates.fastestlap = fl.FastestLap.Time.time;
    updates.fastestlapnumber = fl.FastestLap.lap;
  }
}

function applyInfoboxUpdates(
  wikitext: string,
  updates: Record<string, string>,
): { wikitext: string; changed: boolean } {
  const range = findInfoboxRange({ wikitext });
  if (!range) return { wikitext, changed: false };
  let infobox = range.content;
  let changed = false;
  for (const [key, val] of Object.entries(updates)) {
    if (!isInfoboxParameterEmpty({ value: getInfoboxParameterValue({ infobox, key }) })) continue;
    const next = updateParameterInInfobox({ infobox, key, value: val });
    if (next !== infobox) {
      infobox = next;
      changed = true;
    }
  }
  if (!changed) return { wikitext, changed: false };
  return {
    wikitext: wikitext.slice(0, range.start) + infobox + wikitext.slice(range.end),
    changed: true,
  };
}

async function syncInfoboxSection(page: GpPageBuildState): Promise<void> {
  if (page.state.gpPageSectionState.infobox) return;
  const updates: Record<string, string> = {};
  addQualiInfoboxUpdates(updates, page.state, page.data);
  addSprintInfoboxUpdates(updates, page.state, page.data);
  addRaceInfoboxUpdates(updates, page.state, page.data);
  if (Object.keys(updates).length > 0) {
    const applied = applyInfoboxUpdates(page.updatedContent, updates);
    if (applied.changed) {
      page.updatedContent = applied.wikitext;
      page.changes.push('Infobox');
    }
  }
  if (!page.state.timing.isRaceConcluded) return;
  const complete = isInfoboxSyncComplete({
    wikitext: page.updatedContent,
    options: {
      hasQualiData: hasQualifyingSessionTimes(page.data.qualiResults),
      hasSprintData: Boolean(page.state.race.Sprint && page.data.sprintResults.length > 0),
      hasRaceData: page.data.gpResults.length > 0,
    },
  });
  if (!complete) return;
  if (page.changes.includes('Infobox')) queueSection(page, 'infobox');
  else await markSectionImmediate(page, 'infobox');
}

function hasSprintQualiData(state: RoundSyncState, data: RoundData): boolean {
  return (
    Boolean(state.race.Sprint) &&
    state.timing.isSprintQualiConcluded &&
    data.sprintQualiResults.length > 0
  );
}

function needsSprintQualiSync(page: GpPageBuildState, headers: string[]): boolean {
  if (!hasSprintQualiData(page.state, page.data)) return false;
  if (!page.state.gpPageSectionState.sprint_qualifying) return true;
  return !headers.some((h) => pageContainsHeader(page.updatedContent, h));
}

function syncSprintQualiTable(page: GpPageBuildState): void {
  const headers = [
    '====Sprint Qualifying Results====',
    '==== Sprint Qualifying Results ====',
    '=== Sprint Qualifying ===',
    '===Sprint Qualifying===',
  ];
  if (!needsSprintQualiSync(page, headers)) return;
  const best = findBestHeader({
    fullText: page.updatedContent,
    options: headers,
    defaultHeader: '====Sprint Qualifying Results====',
  });
  replaceAndTrackSection(
    page,
    best,
    generateSprintQualifyingWikitext(page.data.sprintQualiResults),
    'Sprint Qualifying Results',
  );
  page.pendingSections.push('sprint_qualifying');
}

function syncQualiAndGridTables(page: GpPageBuildState): void {
  const { state, data } = page;
  if (!state.timing.isQualiConcluded || !hasQualifyingSessionTimes(data.qualiResults)) return;
  const headers = [
    '=== Qualifying Results ===',
    '==== Qualifying Results ====',
    '=== Qualifying ===',
    '==== Qualifying ===',
    '===Qualifying Results===',
    '===Qualifying===',
  ];
  const best = findBestHeader({
    fullText: page.updatedContent,
    options: headers,
    defaultHeader: '=== Qualifying Results ===',
  });
  const needsQuali =
    !state.gpPageSectionState.qualifying ||
    !qualifyingWikitextHasLapTimes(getSectionContent(page.updatedContent, best));
  if (needsQuali) {
    replaceAndTrackSection(
      page,
      best,
      generateQualifyingWikitext(data.qualiResults),
      'Qualifying Results',
    );
    page.pendingSections.push('qualifying');
  }
  if (!state.gpPageSectionState.grid || needsQuali) {
    const gridHeader = findBestHeader({
      fullText: page.updatedContent,
      options: [
        '==== Starting Grid ====',
        '=== Starting Grid ===',
        '==== Race Grid ====',
        '=== Race Grid ===',
        '===Grid===',
        '==== Grid ====',
        '=== Grid ===',
      ],
      defaultHeader: '==== Starting Grid ====',
    });
    replaceAndTrackSection(
      page,
      gridHeader,
      generateGridWikitext(data.qualiResults),
      'Starting Grid',
    );
    page.pendingSections.push('grid');
  }
}

interface ResultSectionTarget {
  section: GpPageSection;
  headers: string[];
  wikitext: string;
  changeLabel: string;
}

async function syncSingleResultSection(
  page: GpPageBuildState,
  target: ResultSectionTarget,
): Promise<void> {
  const best = findBestHeader({
    fullText: page.updatedContent,
    options: target.headers,
    defaultHeader: target.headers[0],
  });
  if (replaceAndTrackSection(page, best, target.wikitext, target.changeLabel)) {
    queueSection(page, target.section);
  } else {
    await markSectionImmediate(page, target.section);
  }
}

function canSyncStandingsSection(page: GpPageBuildState): boolean {
  const { state, data } = page;
  if (!state.timing.isRaceConcluded || data.gpResults.length === 0) return false;
  if (data.currentDrivers.length === 0 || data.currentConstructors.length === 0) return false;
  return (
    !state.gpPageSectionState.standings || state.allowQualiTimesRepair || state.allowContentRepair
  );
}

async function syncStandingsSection(page: GpPageBuildState): Promise<void> {
  if (!canSyncStandingsSection(page)) return;
  const header = findBestHeader({
    fullText: page.updatedContent,
    options: ['== Standings ==', '==Standings==', '=== Standings ===', '===Standings==='],
    defaultHeader: '== Standings ==',
  });
  const wikitext = generateStandingsWikitext(
    page.data.currentDrivers,
    page.data.prevDrivers,
    page.data.currentConstructors,
    page.data.prevConstructors,
  );
  if (replaceAndTrackSection(page, header, wikitext, 'Championship Standings'))
    queueSection(page, 'standings');
  else if (!page.state.gpPageSectionState.standings) await markSectionImmediate(page, 'standings');
}

function isSprintResultsReady(state: RoundSyncState, data: RoundData): boolean {
  return (
    Boolean(state.race.Sprint) && state.timing.isSprintConcluded && data.sprintResults.length > 0
  );
}

async function syncSprintResultTable(page: GpPageBuildState): Promise<void> {
  if (!isSprintResultsReady(page.state, page.data)) return;
  if (page.state.gpPageSectionState.sprint_results) return;
  await syncSingleResultSection(page, {
    section: 'sprint_results',
    headers: ['=== Sprint Results ===', '==== Sprint Results ====', '=== Sprint ==='],
    wikitext: generateRaceWikitext(page.data.sprintResults, true),
    changeLabel: 'Sprint Results',
  });
}

function isMainRaceResultsReady(state: RoundSyncState, data: RoundData): boolean {
  return state.timing.isRaceConcluded && data.gpResults.length > 0;
}

async function syncMainRaceResultTable(page: GpPageBuildState): Promise<void> {
  if (!isMainRaceResultsReady(page.state, page.data)) return;
  if (page.state.gpPageSectionState.race_results) return;
  await syncSingleResultSection(page, {
    section: 'race_results',
    headers: [
      '=== Race Results ===',
      '==== Race Results ====',
      '=== Results ===',
      '===Results===',
      '=== Race ===',
    ],
    wikitext: generateRaceWikitext(page.data.gpResults, false),
    changeLabel: 'Race Results',
  });
}

async function syncSessionResultTables(page: GpPageBuildState): Promise<void> {
  syncSprintQualiTable(page);
  syncQualiAndGridTables(page);
  await syncSprintResultTable(page);
  await syncMainRaceResultTable(page);
  await syncStandingsSection(page);
}

function wrapBackgroundReportTemplates(
  page: GpPageBuildState,
  header: string,
  text: string,
): string {
  const { weatherTemplate, tyresTemplate } = extractBackgroundTemplates(
    getSectionContent(page.updatedContent, header),
  );
  const defaultWeather = page.state.race.Sprint
    ? '{{WeatherSprint/2023\n| fp1 = \n| quali = \n| Sprint_shootout = \n| sprint = \n| race = \n}}'
    : '{{Weather|fp1=|fp2=|fp3=|qualification=|race=}}';
  return `${weatherTemplate || defaultWeather}${tyresTemplate || '{{AvailableTyres/2023|H=|M=|S=}}'}\n${text}`;
}

function hasAnyPostPracticeSessionConcluded(timing: RoundSyncState['timing']): boolean {
  return (
    timing.isQualiConcluded ||
    timing.isSprintQualiConcluded ||
    timing.isSprintConcluded ||
    timing.isRaceConcluded
  );
}

function buildWeekendReportCandidates(
  state: RoundSyncState,
  data: RoundData,
): ReportSectionCandidate[] {
  const hasQuali = state.timing.isQualiConcluded && hasQualifyingSessionTimes(data.qualiResults);
  const hasSprintQuali = Boolean(
    state.race.Sprint && state.timing.isSprintQualiConcluded && data.sprintQualiResults.length > 0,
  );
  const hasSprint = Boolean(
    state.race.Sprint && state.timing.isSprintConcluded && data.sprintResults.length > 0,
  );
  const hasRace = state.timing.isRaceConcluded && data.gpResults.length > 0;
  return [
    {
      header: '==Background==',
      title: 'Background',
      section: 'background_report' as GpPageSection,
      active: state.timing.isBackgroundTime,
    },
    {
      header: '=== Sprint Qualifying ===',
      title: 'Sprint Qualifying',
      section: 'sprint_qualifying_report' as GpPageSection,
      sessionName: 'Sprint Qualifying',
      active: hasSprintQuali,
    },
    { header: '=== Q1 ===', title: 'Q1', section: 'q1_report' as GpPageSection, active: hasQuali },
    { header: '=== Q2 ===', title: 'Q2', section: 'q2_report' as GpPageSection, active: hasQuali },
    { header: '=== Q3 ===', title: 'Q3', section: 'q3_report' as GpPageSection, active: hasQuali },
    {
      header: '=== Sprint Report ===',
      title: 'Sprint Report',
      section: 'sprint_report' as GpPageSection,
      active: hasSprint,
    },
    {
      header: '== Race == ',
      title: 'Race Report',
      section: 'race_report' as GpPageSection,
      active: hasRace,
    },
  ].filter((c) => c.active);
}

async function syncWeekendReportSections(page: GpPageBuildState): Promise<void> {
  const toGenerate = await filterEmptyReportSections(
    page,
    buildWeekendReportCandidates(page.state, page.data),
  );
  if (toGenerate.length === 0) return;

  const ctx = generatePromptContext({
    race: page.state.race,
    drivers: page.data.drivers,
    standings: {
      driverStandings: page.data.prevDrivers || [],
      constructorStandings: page.data.prevConstructors || [],
    },
    qualiResults: page.data.qualiResults,
    sprintResults: page.data.sprintResults,
    raceResults: page.data.gpResults,
    sprintQualiResults: page.data.sprintQualiResults,
  });
  await generateParallelReports(page, toGenerate, ctx, (title, header, text) =>
    title === 'Background' ? wrapBackgroundReportTemplates(page, header, text) : text,
  );
}

async function markAllPendingSections(page: GpPageBuildState): Promise<void> {
  for (const sec of page.pendingSections) await markSectionImmediate(page, sec);
}

async function publishGpPageUpdates(page: GpPageBuildState): Promise<void> {
  if (page.changes.length === 0 && !page.isNewPage) {
    await markAllPendingSections(page);
    return;
  }
  const suffix = page.changes.length > 0 ? ` with updates: ${page.changes.join(', ')}` : '';
  const summary = page.isNewPage
    ? `Automated creation of GP page${suffix}`
    : `Automated update of GP page sections: ${page.changes.join(', ')}`;
  const result = await editPageWithRetry(
    page.cron.domain,
    await page.cron.getSession(),
    page.gpPageTitle,
    page.updatedContent,
    summary,
    page.cron.apiEndpoint,
    {
      persistOnFailure: true,
      meta: { gpRound: page.state.round, gpSections: [...page.pendingSections] },
    },
  );
  if (result === 'published') await markAllPendingSections(page);
}

async function initializeGpPageContent(
  cron: CronContext,
  state: RoundSyncState,
  data: RoundData,
  gpPageTitle: string,
): Promise<{ isNewPage: boolean; currentContent: string }> {
  const pageInfo = await getPageContent(
    cron.domain,
    gpPageTitle,
    undefined,
    cron.apiEndpoint,
    cron.proxySecret,
    cron.env.F1_WIKI_STATE,
  );
  if (pageInfo.exists) return { isNewPage: false, currentContent: pageInfo.content };
  if (data.drivers.length === 0)
    data.drivers = await getDriversForRaceWithFallback(ACTIVE_SEASON, state.round, cron.apiCtx);
  const officialName = await fetchOfficialRaceName(
    ACTIVE_SEASON,
    getF1RacingKey(state.raceName),
  ).catch(() => null);
  return {
    isNewPage: true,
    currentContent: generateBlankGPWikitext(state.race, data.drivers, officialName),
  };
}

export async function syncGpPageForRound(
  cron: CronContext,
  state: RoundSyncState,
  data: RoundData,
): Promise<void> {
  if (cron.careerReprocessOnly) return;
  if (state.gpPageFullySynced && !state.allowQualiTimesRepair) return;

  const gpPageTitle = `${ACTIVE_SEASON} ${state.raceName}`;
  const init = await initializeGpPageContent(cron, state, data, gpPageTitle);
  if (await loadPendingWikiEdit(cron.env.F1_WIKI_STATE, gpPageTitle)) return;

  const page: GpPageBuildState = {
    cron,
    state,
    data,
    gpPageTitle,
    racingKey: getF1RacingKey(state.raceName),
    isNewPage: init.isNewPage,
    updatedContent: init.currentContent,
    changes: [],
    pendingSections: [],
    pdfText: null,
    pdfLoaded: false,
  };
  await syncEntryListSection(page);
  await syncPracticeSections(page);
  if (hasAnyPostPracticeSessionConcluded(state.timing)) {
    await syncSessionResultTables(page);
    await syncInfoboxSection(page);
    await syncWeekendReportSections(page);
  }
  await publishGpPageUpdates(page);
}
