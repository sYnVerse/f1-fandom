import { Driver, PracticeSessionData, QualifyingResult, driverNameHasGluedTla } from './f1-api';
import {
  buildDriverNameLookup,
  FiaDriverRow,
  getFlagFromNatCode,
  parseFiaEntryListPdf,
} from './fia-pdf-parser';
import { DRIVER_TO_CONSTRUCTOR_2026 } from './season-roster-2026';
import { findSectionRanges, splitLines } from './wikitext-parse';
import { sanitizeWikiLinkText, sanitizeWikiNumber } from './wikitext-sanitize';
import {
  buildRaceDriverKeys,
  canonicalizeTestDriverWikiName,
  isRaceDriver,
  lookupTestDriverEntry,
  lookupTestDriverNationality,
  teamNameToConstructorId,
  TestDriverEntry,
} from './wikitext-entry-list';
import {
  convertTimeDifferentialToAbsolute,
  getFlag,
  getTeamTemplate,
  isUsableTeamTemplate,
  resolveDriverTeamTemplate,
  timeToSeconds,
} from './wikitext-helpers';

interface PracticeRenderContext {
  hasSprint: boolean;
  cachedTestDrivers: TestDriverEntry[] | null;
  pdfLookup: Map<string, FiaDriverRow> | null;
  raceDriverKeys: Set<string>;
  driverToConstructorTemplate: Record<string, string>;
  fp1: Record<string, PracticeSessionData> | null;
  fp2: Record<string, PracticeSessionData> | null;
  fp3: Record<string, PracticeSessionData> | null;
  fp1Fastest: string | null;
  fp2Fastest: string | null;
  fp3Fastest: string | null;
}

interface PracticeNameLookupArgs {
  name: string;
  pdfLookup: Map<string, FiaDriverRow> | null;
}

function findPdfRowForPracticeName({
  name,
  pdfLookup,
}: PracticeNameLookupArgs): FiaDriverRow | undefined {
  if (!pdfLookup) return undefined;
  return (
    pdfLookup.get(name.toLowerCase()) ?? pdfLookup.get(name.toLowerCase().replace(/[\s'-]/g, ''))
  );
}

function applyPdfRowToPracticeDriver(
  next: PracticeSessionData,
  pdfRow: FiaDriverRow | undefined,
): PracticeSessionData {
  if (!pdfRow) return next;
  return { ...next, number: pdfRow.number || next.number, teamName: pdfRow.team || next.teamName };
}

function applyCachedToPracticeDriver(
  data: PracticeSessionData,
  cached: TestDriverEntry | undefined,
): PracticeSessionData {
  const number = cached?.number || data.number;
  const teamName =
    cached?.constructorId && !teamNameToConstructorId(data.teamName)
      ? cached.constructorId.replace(/_/g, ' ')
      : data.teamName;
  return { ...data, number, teamName };
}

function enrichPracticeTestDriver(
  data: PracticeSessionData,
  cachedTestDrivers: TestDriverEntry[] | null,
  pdfLookup: Map<string, FiaDriverRow> | null,
): PracticeSessionData {
  const cached = lookupTestDriverEntry(data.driverName, cachedTestDrivers);
  const withCache = applyCachedToPracticeDriver(data, cached);
  return applyPdfRowToPracticeDriver(
    withCache,
    findPdfRowForPracticeName({ name: data.driverName, pdfLookup }),
  );
}

function firstKnownFlag(candidates: string[]): string | null {
  return candidates.find((flag) => flag && flag !== '{{FIA}}') ?? null;
}

interface PracticeTestDriverFlagArgs {
  name: string;
  cachedTestDrivers: TestDriverEntry[] | null;
  pdfRow?: FiaDriverRow;
}

function resolvePracticeTestDriverFlag({
  name,
  cachedTestDrivers,
  pdfRow,
}: PracticeTestDriverFlagArgs): string {
  const cached = lookupTestDriverEntry(name, cachedTestDrivers);
  const nationality = lookupTestDriverNationality(name);
  const known = firstKnownFlag([
    cached?.flag ?? '',
    pdfRow ? getFlagFromNatCode(pdfRow.natCode) : '',
    nationality ? getFlag(nationality) : '',
  ]);
  return known ?? cached?.flag ?? '{{FIA}}';
}

function isValidTestDriverRow(enriched: PracticeSessionData): boolean {
  const pos = enriched.position?.trim() ?? '';
  const time = enriched.time?.trim() ?? '';
  return /^\d+$/.test(pos) && Boolean(time) && time !== 'No Time';
}

function collectTestDriversFromSession(
  sessionData: Record<string, PracticeSessionData> | null,
  ctx: Pick<PracticeRenderContext, 'cachedTestDrivers' | 'pdfLookup' | 'raceDriverKeys'>,
): PracticeSessionData[] {
  if (!sessionData) return [];
  const seen = new Set<string>();
  const rows: PracticeSessionData[] = [];
  for (const data of Object.values(sessionData)) {
    if (isRaceDriver(data.driverName, ctx.raceDriverKeys)) continue;
    const enriched = enrichPracticeTestDriver(data, ctx.cachedTestDrivers, ctx.pdfLookup);
    if (!isValidTestDriverRow(enriched)) continue;
    const key = enriched.driverName.toLowerCase().replace(/[\s'-]/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(enriched);
  }
  return rows.sort((a, b) => parseInt(a.number, 10) - parseInt(b.number, 10));
}

function dedupeTestDriverRows(rows: PracticeSessionData[]): PracticeSessionData[] {
  const seen = new Set<string>();
  return rows.filter((td) => {
    const key = td.driverName.toLowerCase().replace(/[\s'-]/g, '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isAbsoluteLapTime(time: string): boolean {
  return Boolean(time) && time.includes(':') && !time.startsWith('+');
}

function findFastestPracticeTime(
  sessionData: Record<string, PracticeSessionData> | null,
): string | null {
  if (!sessionData) return null;
  const values = Object.values(sessionData);
  const p1 = values.find((d) => d.position === '1');
  if (p1) return p1.time;

  return values
    .filter((d) => isAbsoluteLapTime(d.time))
    .reduce<string | null>(
      (best, d) => (!best || timeToSeconds(d.time) < timeToSeconds(best) ? d.time : best),
      null,
    );
}

interface SessionKeyMatchArgs {
  entryKey: string;
  targetLower: string;
  targetCompact: string;
}

function sessionKeyMatchesDriver({
  entryKey,
  targetLower,
  targetCompact,
}: SessionKeyMatchArgs): boolean {
  const cleanK = entryKey.toLowerCase().replace(/[\s'-]/g, '');
  return cleanK === targetCompact || cleanK.includes(targetLower) || targetLower.includes(cleanK);
}

interface SessionDriverLookupArgs {
  sessionData: Record<string, PracticeSessionData>;
  driverName: string;
}

function findSessionEntryForDriver({
  sessionData,
  driverName,
}: SessionDriverLookupArgs): PracticeSessionData | null {
  const targetLower = driverName.toLowerCase();
  const targetCompact = targetLower.replace(/[\s'-]/g, '');
  const matched = Object.entries(sessionData).find(([k]) =>
    sessionKeyMatchesDriver({ entryKey: k, targetLower, targetCompact }),
  );
  return matched ? matched[1] : null;
}

function isDifferentialTime(time: string): boolean {
  return time.startsWith('+') || (time.endsWith('s') && !time.includes(':'));
}

interface PracticeTimeArgs {
  time: string;
  fastestTime: string | null;
}

function canConvertToAbsoluteTime({ time, fastestTime }: PracticeTimeArgs): boolean {
  if (!time || time === 'No Time') return false;
  if (!fastestTime) return false;
  return isDifferentialTime(time);
}

function normalizeDisplayedPracticeTime(args: PracticeTimeArgs): string {
  if (!args.fastestTime || !canConvertToAbsoluteTime(args)) return args.time;
  return convertTimeDifferentialToAbsolute(args.fastestTime, args.time);
}

interface PracticeSessionCellsArgs {
  sessionData: Record<string, PracticeSessionData> | null;
  fastestTime: string | null;
  driverName: string;
}

function renderPracticeSessionCells({
  sessionData,
  fastestTime,
  driverName,
}: PracticeSessionCellsArgs): string {
  const dnp = '\n| colspan="2" align=center | {{abbr|DNP|Did Not Participate}}';
  if (!sessionData) return dnp;
  const matched = findSessionEntryForDriver({ sessionData, driverName });
  if (!matched) return dnp;
  return `\n| ${normalizeDisplayedPracticeTime({ time: matched.time, fastestTime })}\n| align=center | ${matched.position}`;
}

function findTestDriverConstructorId(
  entry: PracticeSessionData,
  cached: TestDriverEntry | undefined,
  pdfRow: FiaDriverRow | undefined,
): string | null {
  if (cached?.constructorId) return cached.constructorId;
  const fromTeam = teamNameToConstructorId(entry.teamName);
  if (fromTeam) return fromTeam;
  if (!pdfRow) return null;
  return teamNameToConstructorId(pdfRow.team || pdfRow.constructor || '');
}

function resolveTestDriverTeamTemplate(
  entry: PracticeSessionData,
  cached: TestDriverEntry | undefined,
  pdfRow: FiaDriverRow | undefined,
): string {
  const constructorId = findTestDriverConstructorId(entry, cached, pdfRow);
  return constructorId
    ? getTeamTemplate(constructorId, entry.teamName || constructorId)
    : getTeamTemplate('unknown', entry.teamName || 'Unknown');
}

function renderTestDriverIdentity(
  entry: PracticeSessionData,
  ctx: PracticeRenderContext,
): { num: string; name: string; flag: string; team: string } {
  const pdfRow = findPdfRowForPracticeName({ name: entry.driverName, pdfLookup: ctx.pdfLookup });
  const cached = lookupTestDriverEntry(entry.driverName, ctx.cachedTestDrivers);
  const name = sanitizeWikiLinkText(
    cached?.name || canonicalizeTestDriverWikiName(entry.driverName),
  );
  return {
    num: sanitizeWikiNumber(cached?.number || pdfRow?.number || entry.number || '0'),
    name,
    flag: resolvePracticeTestDriverFlag({ name, cachedTestDrivers: ctx.cachedTestDrivers, pdfRow }),
    team: resolveTestDriverTeamTemplate(entry, cached, pdfRow),
  };
}

function renderRaceDriverIdentity(
  entry: Driver,
  ctx: PracticeRenderContext,
): { num: string; name: string; flag: string; team: string } {
  const name = [sanitizeWikiLinkText(entry.givenName), sanitizeWikiLinkText(entry.familyName)]
    .filter(Boolean)
    .join(' ');
  return {
    num: sanitizeWikiNumber(entry.permanentNumber || '0'),
    name,
    flag: getFlag(entry.nationality),
    team: resolveDriverTeamTemplate(entry.driverId, ctx.driverToConstructorTemplate),
  };
}

function renderPracticeTableRow(
  entry: Driver | PracticeSessionData,
  ctx: PracticeRenderContext,
): string {
  const id =
    'driverName' in entry
      ? renderTestDriverIdentity(entry, ctx)
      : renderRaceDriverIdentity(entry, ctx);
  let row = `\n|-\n! ${id.num}\n| ${id.flag} [[${id.name}]]\n| ${id.team}`;
  row += renderPracticeSessionCells({
    sessionData: ctx.fp1,
    fastestTime: ctx.fp1Fastest,
    driverName: id.name,
  });
  if (!ctx.hasSprint) {
    row += renderPracticeSessionCells({
      sessionData: ctx.fp2,
      fastestTime: ctx.fp2Fastest,
      driverName: id.name,
    });
    row += renderPracticeSessionCells({
      sessionData: ctx.fp3,
      fastestTime: ctx.fp3Fastest,
      driverName: id.name,
    });
  }
  return row;
}

function buildPracticeTableHeader(hasSprint: boolean): string {
  let header = `===Practice Results===
The full practice results for the '''{{PAGENAME}}''' are outlined below:

{| class="wikitable sortable" style="width:100%"
! rowspan="2" |<span style="cursor:help;" title="Car number">No.</span>!! rowspan="2" class="unsortable" |Driver!! rowspan="2" class="unsortable" |Team!! colspan="2" class="unsortable" |FP1`;
  if (!hasSprint) {
    header += ' !! colspan="2" class="unsortable" |FP2 !! colspan="2" class="unsortable" |FP3';
  }
  header += '\n|-\n!Time!!Pos';
  if (!hasSprint) header += '!!Time!!Pos!!Time!!Pos';
  return header;
}

function buildPracticeTableFooter(hasSprint: boolean): string {
  const colspan = hasSprint ? 8 : 14;
  const p1 =
    '<ref name="P1">[https://www.fia.com/system/files/decision-document/{{lc: {{PAGENAMEE}}}}_-_free_practice_1_classification.pdf {{PAGENAME}} - FP1 Classification] (PDF). Fédération Internationale de l\'Automobile.</ref>';
  if (hasSprint) {
    return `\n|-\n! colspan="${colspan}" style="text-align:center" |'''Source:''' ${p1}\n|}`;
  }
  const p2 =
    '<ref name="P2">[https://www.fia.com/system/files/decision-document/{{lc: {{PAGENAMEE}}}}_-_free_practice_2_classification.pdf {{PAGENAME}} - FP2 Classification] (PDF). Fédération Internationale de l\'Automobile.</ref>';
  const p3 =
    '<ref name="P3">[https://www.fia.com/system/files/decision-document/{{lc: {{PAGENAMEE}}}}_-_free_practice_3_classification.pdf {{PAGENAME}} - FP3 Classification] (PDF). Fédération Internationale de l\'Automobile.</ref>';
  return `\n|-\n! colspan="${colspan}" style="text-align:center" |'''Source:''' ${p1}${p2}${p3}\n|}`;
}

function buildQualiTeamTemplateMap(
  qualiResults: QualifyingResult[] | null,
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const q of qualiResults ?? []) {
    const template = getTeamTemplate(q.constructor.constructorId, q.constructor.name);
    if (isUsableTeamTemplate(template)) map[q.driver.driverId] = template;
  }
  return map;
}

export interface PracticeWikitextOptions {
  hasSprint?: boolean;
  pdfText?: string | null;
  testDrivers?: TestDriverEntry[] | null;
}

function buildPracticeRenderContext(
  drivers: Driver[],
  qualiResults: QualifyingResult[] | null,
  sessions: {
    fp1: Record<string, PracticeSessionData> | null;
    fp2: Record<string, PracticeSessionData> | null;
    fp3: Record<string, PracticeSessionData> | null;
  },
  options?: PracticeWikitextOptions,
): PracticeRenderContext {
  const pdfLookup = options?.pdfText
    ? buildDriverNameLookup(parseFiaEntryListPdf(options.pdfText, drivers).fp1TestDrivers)
    : null;
  return {
    hasSprint: options?.hasSprint ?? false,
    cachedTestDrivers: options?.testDrivers ?? null,
    pdfLookup,
    raceDriverKeys: buildRaceDriverKeys(drivers),
    driverToConstructorTemplate: buildQualiTeamTemplateMap(qualiResults),
    fp1: sessions.fp1,
    fp2: sessions.fp2,
    fp3: sessions.fp3,
    fp1Fastest: findFastestPracticeTime(sessions.fp1),
    fp2Fastest: findFastestPracticeTime(sessions.fp2),
    fp3Fastest: findFastestPracticeTime(sessions.fp3),
  };
}

function sortPracticeEntries(
  drivers: Driver[],
  ctx: PracticeRenderContext,
): Array<Driver | PracticeSessionData> {
  const extraFp2 = ctx.hasSprint ? null : ctx.fp2;
  const extraFp3 = ctx.hasSprint ? null : ctx.fp3;
  const testDriverRows = dedupeTestDriverRows([
    ...collectTestDriversFromSession(ctx.fp1, ctx),
    ...collectTestDriversFromSession(extraFp2, ctx),
    ...collectTestDriversFromSession(extraFp3, ctx),
  ]);
  const rosterDrivers = drivers.filter((d) => DRIVER_TO_CONSTRUCTOR_2026[d.driverId]);
  return [...rosterDrivers, ...testDriverRows].sort(
    (a, b) => getEntryCarNumber(a) - getEntryCarNumber(b),
  );
}

function getEntryCarNumber(entry: Driver | PracticeSessionData): number {
  const raw = 'permanentNumber' in entry ? entry.permanentNumber : entry.number;
  return parseInt(raw || '0', 10);
}

export interface GeneratePracticeWikitextInput {
  drivers: Driver[];
  qualiResults: QualifyingResult[] | null;
  fp1?: Record<string, PracticeSessionData> | null;
  fp2?: Record<string, PracticeSessionData> | null;
  fp3?: Record<string, PracticeSessionData> | null;
  options?: PracticeWikitextOptions;
}

// Generate PRACTICE results wikitext
export function generatePracticeWikitext(input: GeneratePracticeWikitextInput): string {
  const { drivers, qualiResults, fp1 = null, fp2 = null, fp3 = null, options } = input;
  const ctx = buildPracticeRenderContext(drivers, qualiResults, { fp1, fp2, fp3 }, options);
  const rows = sortPracticeEntries(drivers, ctx)
    .map((entry) => renderPracticeTableRow(entry, ctx))
    .join('');
  return buildPracticeTableHeader(ctx.hasSprint) + rows + buildPracticeTableFooter(ctx.hasSprint);
}

const PRACTICE_RESULTS_HEADERS = [
  '=== Practice Results ===',
  '==== Practice Results ====',
  '===Practice Results===',
];

/** Extract the Practice Results section body from a GP page (heading through next heading). */
export function extractPracticeResultsSection(pageWikitext: string): string | null {
  for (const header of PRACTICE_RESULTS_HEADERS) {
    const ranges = findSectionRanges(pageWikitext, header);
    if (ranges.length > 0) {
      const { startLine, endLine } = ranges[0];
      return splitLines(pageWikitext).slice(startLine, endLine).join('\n');
    }
  }
  return null;
}

/** True when any wiki link target looks like an F1.com glued-TLA name (e.g. Paul AronARO). */
export function practiceWikitextHasGluedDriverNames(wikitext: string): boolean {
  const linkRe = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(wikitext)) !== null) {
    if (driverNameHasGluedTla(match[1].trim())) return true;
  }
  return false;
}

function countPracticeDriverLinks(wikitext: string): number {
  const linkRe = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(wikitext)) !== null) {
    const name = match[1].trim();
    if (name.includes('Test Driver') || name.startsWith('#')) continue;
    if (/\s/.test(name) || driverNameHasGluedTla(name)) count++;
  }
  return count;
}

interface WikitextPair {
  existing: string;
  next: string;
}

function hasWorseFiaPlaceholderCount({ existing, next }: WikitextPair): boolean {
  const existingFia = (existing.match(/\{\{FIA\}\}/g) || []).length;
  const newFia = (next.match(/\{\{FIA\}\}/g) || []).length;
  return newFia > existingFia;
}

function isPracticeTableLostDrivers({ existing, next }: WikitextPair): boolean {
  const existingDrivers = countPracticeDriverLinks(existing);
  return (
    existingDrivers >= 10 && countPracticeDriverLinks(next) < Math.floor(existingDrivers * 0.5)
  );
}

interface FallbackGluedCheckArgs {
  pair: WikitextPair;
  existingGlued: boolean;
  options?: { usedF1comFallback?: boolean; rawHadGluedTlas?: boolean };
}

function shouldSkipFallbackGluedRegression({
  pair,
  existingGlued,
  options,
}: FallbackGluedCheckArgs): boolean {
  if (!options?.usedF1comFallback || !options?.rawHadGluedTlas) return false;
  if (existingGlued) return false;
  return hasWorseFiaPlaceholderCount(pair);
}

/**
 * Avoid overwriting a healthy Practice Results section with a degraded regen
 * (F1.com TLA-glued names still present, or far fewer driver rows).
 */
export function shouldSkipDegradedPracticeOverwrite(
  existingPageWikitext: string,
  newPracticeWikitext: string,
  options?: { usedF1comFallback?: boolean; rawHadGluedTlas?: boolean },
): boolean {
  const existing = extractPracticeResultsSection(existingPageWikitext);
  if (!existing?.includes('wikitable')) return false;

  const existingGlued = practiceWikitextHasGluedDriverNames(existing);
  if (practiceWikitextHasGluedDriverNames(newPracticeWikitext) && !existingGlued) return true;
  const pair: WikitextPair = { existing, next: newPracticeWikitext };
  if (isPracticeTableLostDrivers(pair)) return true;
  return shouldSkipFallbackGluedRegression({ pair, existingGlued, options });
}
