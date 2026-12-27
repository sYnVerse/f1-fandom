import { Driver, PracticeSessionData, stripTrailingDriverTla } from './f1-api';
import {
  buildDriverNameLookup,
  FiaDriverRow,
  getFlagFromNatCode,
  parseFiaEntryListPdf,
} from './fia-pdf-parser';
import { DRIVER_TO_CONSTRUCTOR_2026 } from './season-roster-2026';
import { getFlag } from './wikitext-helpers';

export interface TeamEntryDetails {
  entrant: string;
  constructor: string;
  chassis: string;
  engine: string;
  model: string;
  tyre: string;
}

export interface TestDriverEntry {
  number: string;
  name: string;
  flag: string;
  constructorId: string;
}

export const TEAM_DETAILS_2026: Record<string, TeamEntryDetails> = {
  mclaren: {
    entrant: '{{GBR}} [[McLaren|McLaren Mastercard F1 Team]]',
    constructor: '{{McLaren-CON}}',
    chassis: '[[McLaren MCL40|MCL40]]',
    engine: '{{Mercedes-ENG}}',
    model: '[[Mercedes-AMG F1 M17|F1 M17]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  sauber: {
    entrant: '{{SUI}} [[Sauber|Revolut Audi F1 Team]]',
    constructor: '[[Audi]]',
    chassis: '[[Sauber R26|R26]]',
    engine: '{{Audi-ENG}}',
    model: '[[Audi AFR 26|AFR 26]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  audi: {
    entrant: '{{SUI}} [[Audi|Audi Revolut F1 Team]]',
    constructor: '[[Audi]]',
    chassis: '[[Audi R26|R26]]',
    engine: '{{Audi-ENG}}',
    model: '[[Audi AFR 26|AFR 26]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  red_bull: {
    entrant: '{{AUT}} [[Red Bull Racing|Oracle Red Bull Racing]]',
    constructor: '{{Red Bull-CON}}',
    chassis: '[[Red Bull RB22|RB22]]',
    engine: '{{RBPT-ENG}}-{{Ford-ENG}}',
    model: '[[Red Bull Ford DM01|DM01]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  alpine: {
    entrant: '{{FRA}} [[Alpine|BWT Alpine F1 Team]]',
    constructor: '{{Alpine-CON}}',
    chassis: '[[Alpine A526|A526]]',
    engine: '{{Mercedes-ENG}}',
    model: '[[Mercedes-AMG F1 M17|F1 M17]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  cadillac: {
    entrant: '{{USA}} [[Cadillac|Cadillac Formula 1 Team]]',
    constructor: '{{Cadillac-CON}}',
    chassis: '[[Cadillac MAC-26|MAC-26]]',
    engine: '{{Ferrari-ENG}}',
    model: '[[Ferrari 067/6|067/6]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  mercedes: {
    entrant: '{{GER}} [[Mercedes Grand Prix|Mercedes-AMG PETRONAS F1 Team]]',
    constructor: '{{Mercedes-CON}}',
    chassis: '[[Mercedes W17|F1 W17]]',
    engine: '{{Mercedes-ENG}}',
    model: '[[Mercedes-AMG F1 M17|F1 M17]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  aston_martin: {
    entrant: '{{GBR}} [[Aston Martin|Aston Martin Aramco F1 Team]]',
    constructor: '{{Aston Martin-CON}}',
    chassis: '[[Aston Martin AMR26|AMR26]]',
    engine: '{{Honda-ENG}}',
    model: '[[Honda RA626H|RA626H]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  ferrari: {
    entrant: '{{ITA}} [[Scuderia Ferrari|Scuderia Ferrari HP]]',
    constructor: '{{Ferrari-CON}}',
    chassis: '[[Ferrari SF-26|SF-26]]',
    engine: '{{Ferrari-ENG}}',
    model: '[[Ferrari 067/6|067/6]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  williams: {
    entrant: '{{GBR}} [[Williams|Atlassian Williams F1 Team]]',
    constructor: '{{Williams-CON}}',
    chassis: '[[Williams FW48|FW48]]',
    engine: '{{Mercedes-ENG}}',
    model: '[[Mercedes-AMG F1 M17|F1 M17]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  rb: {
    entrant: '{{ITA}} [[Racing Bulls|Visa Cash App Racing Bulls F1 Team]]',
    constructor: '{{Racing Bulls-CON}}',
    chassis: '[[Racing Bulls VCARB 03|VCARB 03]]',
    engine: '{{RBPT-ENG}}-{{Ford-ENG}}',
    model: '[[Red Bull Ford DM01|DM01]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
  haas: {
    entrant: '{{USA}} [[Haas|TGR Haas F1 Team]]',
    constructor: '{{Haas-CON}}',
    chassis: '[[Haas VF-26|VF-26]]',
    engine: '{{Ferrari-ENG}}',
    model: '[[Ferrari 067/6|067/6]] 1.6 [[V6]][[Turbocharger|t]]',
    tyre: '{{Pirelli}}',
  },
};

export function getTeamEntryDetails(constructorId: string): TeamEntryDetails | null {
  return TEAM_DETAILS_2026[constructorId] || null;
}

const TEAM_NAME_TO_CONSTRUCTOR: Record<string, string> = {
  mclaren: 'mclaren',
  ferrari: 'ferrari',
  mercedes: 'mercedes',
  'red bull': 'red_bull',
  'red bull racing': 'red_bull',
  alpine: 'alpine',
  williams: 'williams',
  haas: 'haas',
  'haas f1 team': 'haas',
  'aston martin': 'aston_martin',
  sauber: 'sauber',
  audi: 'audi',
  'racing bulls': 'rb',
  'visa cash app racing bulls': 'rb',
  cadillac: 'cadillac',
};

export function teamNameToConstructorId(teamName: string): string | null {
  const key = teamName.toLowerCase().trim();
  if (!key) return null;
  if (TEAM_NAME_TO_CONSTRUCTOR[key]) return TEAM_NAME_TO_CONSTRUCTOR[key];
  for (const [name, id] of Object.entries(TEAM_NAME_TO_CONSTRUCTOR)) {
    if (key.includes(name) || name.includes(key)) return id;
  }
  return null;
}

/** Strip diacritics for ASCII-insensitive driver name matching (Pérez/Hülkenberg/Ryō). */
export function normalizeDriverNameKey(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const TEST_DRIVER_WIKI_NAMES: Record<string, string> = {
  'ryo hirakawa': 'Ryō Hirakawa',
};

export function canonicalizeTestDriverWikiName(name: string): string {
  const stripped = stripTrailingDriverTla(name);
  return TEST_DRIVER_WIKI_NAMES[normalizeDriverNameKey(stripped)] || stripped;
}

const TEST_DRIVER_NATIONALITIES: Record<string, string> = {
  "patricio o'ward": 'Mexican',
  'patricio oward': 'Mexican',
  'felipe drugovich': 'Brazilian',
  'isack hadjar': 'French',
  'arvid lindblad': 'British',
  'gabriel bortoleto': 'Brazilian',
  'franco colapinto': 'Argentine',
  'andrea kimi antonelli': 'Italian',
  'liam lawson': 'New Zealander',
  'jak crawford': 'American',
  'ryo hirakawa': 'Japanese',
};

export function lookupTestDriverNationality(driverName: string): string | null {
  const key = normalizeDriverNameKey(stripTrailingDriverTla(driverName));
  if (TEST_DRIVER_NATIONALITIES[key]) return TEST_DRIVER_NATIONALITIES[key];
  for (const [name, nationality] of Object.entries(TEST_DRIVER_NATIONALITIES)) {
    const normalized = normalizeDriverNameKey(name);
    if (key.includes(normalized) || normalized.includes(key)) return nationality;
  }
  return null;
}

/** Name keys for the 22 race entrants (excludes FP1-only drivers Jolpica may list). */
export function buildRaceDriverKeys(drivers: Driver[]): Set<string> {
  const keys = new Set<string>();
  for (const driver of drivers) {
    if (!DRIVER_TO_CONSTRUCTOR_2026[driver.driverId]) continue;
    keys.add(driver.driverId.toLowerCase());
    keys.add(`${driver.givenName} ${driver.familyName}`.toLowerCase());
    keys.add(`${driver.givenName}${driver.familyName}`.toLowerCase().replace(/[\s'-]/g, ''));
  }
  return keys;
}

export function isRaceDriver(driverName: string, raceDriverKeys: Set<string>): boolean {
  for (const candidate of [driverName, stripTrailingDriverTla(driverName)]) {
    const lower = candidate.toLowerCase();
    const clean = lower.replace(/[\s'-]/g, '');
    if (raceDriverKeys.has(lower) || raceDriverKeys.has(clean)) return true;
  }
  return false;
}

function driverNameKeys(name: string): string[] {
  const stripped = stripTrailingDriverTla(name);
  const variants = stripped === name ? [name] : [name, stripped];
  const keys: string[] = [];
  for (const variant of variants) {
    const lower = variant.toLowerCase();
    const ascii = normalizeDriverNameKey(variant);
    keys.push(lower, lower.replace(/[\s'-]/g, ''), ascii, ascii.replace(/[\s'-]/g, ''));
  }
  return keys;
}

export function buildTestDriverNameKeys(testDrivers: TestDriverEntry[]): Set<string> {
  const keys = new Set<string>();
  for (const td of testDrivers) {
    for (const key of driverNameKeys(td.name)) keys.add(key);
  }
  return keys;
}

export function isKnownTestDriver(driverName: string, testDriverKeys: Set<string>): boolean {
  return driverNameKeys(driverName).some((key) => testDriverKeys.has(key));
}

export function lookupTestDriverEntry(
  driverName: string,
  testDrivers: TestDriverEntry[] | null | undefined,
): TestDriverEntry | undefined {
  if (!testDrivers?.length) return undefined;
  const keys = new Set(driverNameKeys(driverName));
  return testDrivers.find((entry) => driverNameKeys(entry.name).some((key) => keys.has(key)));
}

interface LookupFp1Args {
  name: string;
  fp1: Record<string, PracticeSessionData> | null | undefined;
}

function lookupFp1PracticeData({ name, fp1 }: LookupFp1Args): PracticeSessionData | undefined {
  if (!fp1) return undefined;
  const keys = new Set(driverNameKeys(name));
  return Object.values(fp1).find((data) =>
    driverNameKeys(data.driverName).some((key) => keys.has(key)),
  );
}

interface PdfRowLookupArgs {
  name: string;
  pdfLookup: Map<string, FiaDriverRow> | null;
}

function findPdfRowForName({ name, pdfLookup }: PdfRowLookupArgs): FiaDriverRow | undefined {
  if (!pdfLookup) return undefined;
  for (const key of driverNameKeys(name)) {
    const match = pdfLookup.get(key);
    if (match) return match;
  }
  return undefined;
}

function sortByCarNumber<T extends { number: string }>(entries: T[]): T[] {
  return entries.sort((a, b) => parseInt(a.number || '999', 10) - parseInt(b.number || '999', 10));
}

/** Test drivers listed in Jolpica round entry but not in the season race roster. */
export function detectTestDriversFromJolpica(drivers: Driver[]): TestDriverEntry[] {
  const entries = drivers
    .filter((driver) => !DRIVER_TO_CONSTRUCTOR_2026[driver.driverId])
    .map((driver) => {
      const name = canonicalizeTestDriverWikiName(`${driver.givenName} ${driver.familyName}`);
      const nationality = driver.nationality || lookupTestDriverNationality(name);
      return {
        number: driver.permanentNumber || '',
        name,
        flag: nationality ? getFlag(nationality) : '{{FIA}}',
        constructorId: '',
      };
    });
  return sortByCarNumber(entries);
}

function applyPdfEnrichment(entry: TestDriverEntry, pdfRow?: FiaDriverRow): TestDriverEntry {
  if (!pdfRow) return entry;
  return {
    ...entry,
    number: pdfRow.number || entry.number,
    flag: getFlagFromNatCode(pdfRow.natCode) || entry.flag,
    constructorId:
      teamNameToConstructorId(pdfRow.team) ||
      teamNameToConstructorId(pdfRow.constructor) ||
      entry.constructorId,
  };
}

function applyFp1Enrichment(
  entry: TestDriverEntry,
  fp1Data?: PracticeSessionData,
): TestDriverEntry {
  if (!fp1Data) return entry;
  return {
    ...entry,
    number: entry.number || fp1Data.number,
    constructorId: entry.constructorId || teamNameToConstructorId(fp1Data.teamName) || '',
  };
}

function enrichTestDriverEntry(
  entry: TestDriverEntry,
  pdfLookup: Map<string, FiaDriverRow> | null,
  fp1?: Record<string, PracticeSessionData> | null,
): TestDriverEntry {
  let enriched = applyPdfEnrichment(entry, findPdfRowForName({ name: entry.name, pdfLookup }));
  enriched = applyFp1Enrichment(enriched, lookupFp1PracticeData({ name: entry.name, fp1 }));
  const name = canonicalizeTestDriverWikiName(enriched.name);
  let flag = enriched.flag;
  if (flag === '{{FIA}}') {
    const nationality = lookupTestDriverNationality(name);
    if (nationality) flag = getFlag(nationality);
  }
  return { ...enriched, name, flag };
}

/** Higher is better: number + team matter most; FIA-only flags score lowest. */
export function testDriverEntryCompleteness(td: TestDriverEntry): number {
  let score = 0;
  if (String(td.number || '').trim()) score += 2;
  if (td.constructorId) score += 2;
  if (td.flag && td.flag !== '{{FIA}}') score += 1;
  return score;
}

/** True when every entry lacks car number and team — typical previous-round Jolpica pollution. */
export function isWeakTestDriverList(testDrivers: TestDriverEntry[]): boolean {
  return (
    testDrivers.length > 0 &&
    testDrivers.every((td) => !String(td.number || '').trim() && !td.constructorId)
  );
}

function selectBaseTestDrivers(
  drivers: Driver[],
  options?: { pdfText?: string | null; fp1?: Record<string, PracticeSessionData> | null },
): TestDriverEntry[] {
  const pdfText = options?.pdfText;
  if (pdfText) {
    const pdfDrivers = detectTestDriversFromPdf(pdfText, drivers);
    if (pdfDrivers.length > 0) return pdfDrivers;
  }
  const fp1Drivers = detectTestDriversFromFp1(drivers, options?.fp1 ?? null, pdfText);
  return fp1Drivers.length > 0 ? fp1Drivers : detectTestDriversFromJolpica(drivers);
}

/**
 * Resolve FP1 test drivers.
 * Priority: FIA PDF (authoritative membership) → FP1 session participants → Jolpica extras.
 */
export function resolveTestDriversForRace(
  drivers: Driver[],
  options?: { pdfText?: string | null; fp1?: Record<string, PracticeSessionData> | null },
): TestDriverEntry[] {
  const pdfLookup = options?.pdfText
    ? buildDriverNameLookup(parseFiaEntryListPdf(options.pdfText, drivers).fp1TestDrivers)
    : null;
  const base = selectBaseTestDrivers(drivers, options);
  return sortByCarNumber(
    base.map((entry) => enrichTestDriverEntry(entry, pdfLookup, options?.fp1)),
  );
}

interface PdfOrTeamConstructorArgs {
  teamName: string;
  pdfRow: FiaDriverRow | undefined;
}

function pickConstructorIdFromPdfOrTeam({ teamName, pdfRow }: PdfOrTeamConstructorArgs): string {
  if (!pdfRow) return teamNameToConstructorId(teamName) || '';
  return teamNameToConstructorId(pdfRow.team) || teamNameToConstructorId(pdfRow.constructor) || '';
}

interface PdfOrNameFlagArgs {
  name: string;
  pdfRow: FiaDriverRow | undefined;
}

function pickFlagFromPdfOrName({ name, pdfRow }: PdfOrNameFlagArgs): string {
  if (pdfRow) return getFlagFromNatCode(pdfRow.natCode);
  const fallbackNat = lookupTestDriverNationality(name);
  return fallbackNat ? getFlag(fallbackNat) : '{{FIA}}';
}

function buildFp1TestDriverEntry(
  data: PracticeSessionData,
  pdfLookup: Map<string, FiaDriverRow> | null,
): TestDriverEntry {
  const name = data.driverName;
  const cleanName = name.toLowerCase().replace(/[\s'-]/g, '');
  const pdfRow = pdfLookup?.get(name.toLowerCase()) ?? pdfLookup?.get(cleanName);
  return {
    number: pdfRow?.number || data.number,
    name: canonicalizeTestDriverWikiName(name),
    flag: pickFlagFromPdfOrName({ name, pdfRow }),
    constructorId: pickConstructorIdFromPdfOrTeam({ teamName: data.teamName, pdfRow }),
  };
}

export function detectTestDriversFromFp1(
  mainDrivers: Driver[],
  fp1: Record<string, PracticeSessionData> | null,
  pdfText?: string | null,
): TestDriverEntry[] {
  if (!fp1 || Object.keys(fp1).length === 0) return [];
  const pdfLookup = pdfText
    ? buildDriverNameLookup(parseFiaEntryListPdf(pdfText, mainDrivers).fp1TestDrivers)
    : null;
  const raceDriverKeys = buildRaceDriverKeys(mainDrivers);
  const seen = new Set<string>();
  const testDrivers: TestDriverEntry[] = [];

  for (const data of Object.values(fp1)) {
    const cleanName = data.driverName.toLowerCase().replace(/[\s'-]/g, '');
    if (isRaceDriver(data.driverName, raceDriverKeys) || seen.has(cleanName)) continue;
    seen.add(cleanName);
    testDrivers.push(buildFp1TestDriverEntry(data, pdfLookup));
  }
  return sortByCarNumber(testDrivers);
}

export function detectTestDriversFromPdf(
  pdfText: string,
  mainDrivers: Driver[],
): TestDriverEntry[] {
  const { fp1TestDrivers } = parseFiaEntryListPdf(pdfText, mainDrivers);
  return sortByCarNumber(
    fp1TestDrivers.map((row) => ({
      number: row.number,
      name: canonicalizeTestDriverWikiName(row.name),
      flag: getFlagFromNatCode(row.natCode),
      constructorId:
        teamNameToConstructorId(row.team) || teamNameToConstructorId(row.constructor) || '',
    })),
  );
}

const ENTRY_LIST_HEADING_VARIANTS = [
  '==Entry List==',
  '== Entry List ==',
  '===Entry List===',
  '=== Entry List ===',
];

export function findEntryListHeadingIndex(wikitext: string): number {
  const indices = ENTRY_LIST_HEADING_VARIANTS.map((variant) => wikitext.indexOf(variant)).filter(
    (idx) => idx !== -1,
  );
  return indices.length > 0 ? Math.min(...indices) : -1;
}

export function formatEntryListRow({ number, flag, name, constructorId }: TestDriverEntry): string {
  const t = constructorId ? getTeamEntryDetails(constructorId) : null;
  const cols = [
    t?.entrant ?? '',
    t?.constructor ?? '',
    t?.chassis ?? '',
    t?.engine ?? '',
    t?.model ?? '',
    t?.tyre ?? '{{Pirelli}}',
  ];
  return `\n|-\n!${number}\n|${flag} [[${name}]]\n|` + cols.join('\n|');
}

export function buildTestDriverSectionRows(testDrivers: TestDriverEntry[]): string {
  if (testDrivers.length === 0) return '';
  let rows = '\n|-\n!colspan="8" | [[Test Driver]]s for [[#FP1|Practice 1]]';
  for (const td of testDrivers) {
    rows += formatEntryListRow(td);
  }
  return rows;
}

interface EntryListInsertQuery {
  wikitext: string;
  headingIndex: number;
}

function findEntryListInsertIndex({ wikitext, headingIndex }: EntryListInsertQuery): number {
  const afterHeading = wikitext.slice(headingIndex);
  const sourceMarkers = [
    "! colspan=\"8\" align=\"center\" |'''Source'''",
    '! colspan="8" | Source:',
    '! colspan="8" align="center" |Source',
  ];
  for (const marker of sourceMarkers) {
    const idx = afterHeading.indexOf(marker);
    if (idx !== -1) return headingIndex + idx;
  }
  const closeIdx = afterHeading.indexOf('|}');
  return closeIdx === -1 ? -1 : headingIndex + closeIdx;
}

export function addTestDriversToEntryList(
  wikitext: string,
  testDrivers: TestDriverEntry[],
): string {
  if (testDrivers.length === 0) return wikitext;
  const headingIndex = findEntryListHeadingIndex(wikitext);
  if (headingIndex === -1) return wikitext;

  const afterLower = wikitext.slice(headingIndex).toLowerCase();
  const newDrivers = testDrivers.filter((td) => !afterLower.includes(td.name.toLowerCase()));
  if (newDrivers.length === 0) return wikitext;

  const insertIndex = findEntryListInsertIndex({ wikitext, headingIndex });
  if (insertIndex === -1) return wikitext;
  return (
    wikitext.slice(0, insertIndex) +
    buildTestDriverSectionRows(newDrivers) +
    '\n' +
    wikitext.slice(insertIndex)
  );
}

export function extractEntryListTable(
  wikitext: string,
): { start: number; end: number; content: string } | null {
  const headingIndex = findEntryListHeadingIndex(wikitext);
  if (headingIndex === -1) return null;
  const afterHeading = wikitext.slice(headingIndex);
  const startRel = afterHeading.indexOf('{|');
  if (startRel === -1) return null;
  const endRel = afterHeading.indexOf('|}', startRel);
  if (endRel === -1) return null;

  const start = headingIndex + startRel;
  const end = headingIndex + endRel + 2;
  return { start, end, content: wikitext.slice(start, end) };
}

/** Extract driver names already marked {{TD}} in a Career Results switch template. */
export function extractTestDriversFromCareerResults(wikitext: string): string[] {
  const names: string[] = [];
  for (const line of wikitext.split('\n')) {
    const match = line.match(/^\|([^=]+)=\s*(.*)$/);
    if (!match) continue;
    const name = match[1].trim();
    if (name !== '#default' && match[2].trim() === '{{TD}}') names.push(name);
  }
  return names;
}

interface CanonicalRewriteArgs {
  lines: string[];
  canonicalByKey: Map<string, string>;
  padWidth: number;
}

function rewriteCareerResultsCanonicalNames({
  lines,
  canonicalByKey,
  padWidth,
}: CanonicalRewriteArgs): boolean {
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^\|([^=]+)=(.*)$/);
    if (!match) continue;
    const rawName = match[1];
    const name = rawName.trim();
    if (name === '#default') continue;
    const canonical = canonicalByKey.get(normalizeDriverNameKey(name));
    if (canonical && canonical !== name) {
      lines[i] = `|${canonical.padEnd(Math.max(rawName.length, padWidth), ' ')}=${match[2]}`;
      changed = true;
    }
  }
  return changed;
}

function collectExistingCareerKeys(lines: string[]): Set<string> {
  const existingKeys = new Set<string>();
  for (const line of lines) {
    const match = line.match(/^\|([^=]+)=/);
    if (!match) continue;
    const name = match[1].trim();
    if (name !== '#default') existingKeys.add(normalizeDriverNameKey(name));
  }
  return existingKeys;
}

/**
 * Append missing test drivers as `|Name = {{TD}}` before `#default` in a Career Results switch template.
 */
export function addTestDriversToCareerResults(
  wikitext: string,
  testDrivers: Array<TestDriverEntry | string>,
): { updatedWikitext: string; changed: boolean } {
  if (!wikitext || testDrivers.length === 0) return { updatedWikitext: wikitext, changed: false };

  const namesToAdd = [
    ...new Set(
      testDrivers
        .map((td) =>
          canonicalizeTestDriverWikiName(typeof td === 'string' ? td.trim() : td.name.trim()),
        )
        .filter(Boolean),
    ),
  ];
  if (namesToAdd.length === 0) return { updatedWikitext: wikitext, changed: false };

  const padWidth = 22;
  const lines = wikitext.split('\n');
  const canonicalByKey = new Map(namesToAdd.map((name) => [normalizeDriverNameKey(name), name]));
  let changed = rewriteCareerResultsCanonicalNames({ lines, canonicalByKey, padWidth });

  const existingKeys = collectExistingCareerKeys(lines);
  const missing = namesToAdd.filter((name) => !existingKeys.has(normalizeDriverNameKey(name)));
  if (missing.length > 0) {
    const defaultIdx = lines.findIndex((line) => /^\|\s*#default\s*=/.test(line));
    if (defaultIdx !== -1) {
      lines.splice(
        defaultIdx,
        0,
        ...missing.map((name) => `|${name.padEnd(padWidth, ' ')} = {{TD}}`),
      );
      changed = true;
    }
  }
  return { updatedWikitext: changed ? lines.join('\n') : wikitext, changed };
}

interface EntryRowText {
  row: string;
}

interface EntryRowLines {
  lines: string[];
}

function isSkippableEntryRow({ row }: EntryRowText): boolean {
  return (
    row.includes('colspan') ||
    row.includes('Source') ||
    row.includes('No.') ||
    row.includes('Driver')
  );
}

function extractWikiLinkFromLine({ row }: EntryRowText): string {
  const linkMatch = row.match(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/);
  return linkMatch ? linkMatch[1].trim() : '';
}

function extractEntryRowDriver({ lines }: EntryRowLines): { number: string; name: string } {
  const numberLine = lines.find((line) => line.startsWith('!'));
  const nameLine = lines.find(
    (line) => line.startsWith('|') && extractWikiLinkFromLine({ row: line }),
  );
  return {
    number: numberLine ? numberLine.slice(1).trim() : '',
    name: nameLine ? extractWikiLinkFromLine({ row: nameLine }) : '',
  };
}

function findRowConstructorId({ lines }: EntryRowLines): string {
  for (const line of lines) {
    const matched = teamNameToConstructorId(line.toLowerCase());
    if (matched) return matched;
  }
  return '';
}

interface TestDriverRowValidationArgs {
  number: string;
  name: string;
  raceDriverKeys: Set<string>;
}

function isValidTestDriverRow({
  number,
  name,
  raceDriverKeys,
}: TestDriverRowValidationArgs): boolean {
  if (!number || !name) return false;
  return !isRaceDriver(name, raceDriverKeys);
}

interface ParseExistingRowsArgs {
  rows: string[];
  raceDriverKeys: Set<string>;
}

function parseExistingTestDriversFromRows({
  rows,
  raceDriverKeys,
}: ParseExistingRowsArgs): TestDriverEntry[] {
  const parsed: TestDriverEntry[] = [];
  for (let i = 1; i < rows.length; i++) {
    if (isSkippableEntryRow({ row: rows[i] })) continue;
    const lines = rows[i].split('\n');
    const { number, name } = extractEntryRowDriver({ lines });
    if (!isValidTestDriverRow({ number, name, raceDriverKeys })) continue;

    const wikiName = canonicalizeTestDriverWikiName(name);
    const nationality = lookupTestDriverNationality(wikiName);
    parsed.push({
      number,
      name: wikiName,
      flag: nationality ? getFlag(nationality) : '{{FIA}}',
      constructorId: findRowConstructorId({ lines }),
    });
  }
  return parsed;
}

function shouldKeepExistingParsedTestDrivers(
  parsed: TestDriverEntry[],
  incoming: TestDriverEntry[],
): boolean {
  if (incoming.length === 0) return true;
  const wikiHasComplete = parsed.some((td) => testDriverEntryCompleteness(td) >= 4);
  return isWeakTestDriverList(incoming) && wikiHasComplete;
}

function combineEntryListTestDrivers(
  parsedTestDrivers: TestDriverEntry[],
  incomingTestDrivers: TestDriverEntry[],
): TestDriverEntry[] {
  const chosen = shouldKeepExistingParsedTestDrivers(parsedTestDrivers, incomingTestDrivers)
    ? parsedTestDrivers
    : incomingTestDrivers;

  const combined = new Map<string, TestDriverEntry>();
  for (const td of chosen) {
    const canonical = { ...td, name: canonicalizeTestDriverWikiName(td.name) };
    combined.set(normalizeDriverNameKey(canonical.name), canonical);
  }
  return sortByCarNumber(Array.from(combined.values()));
}

export function buildRaceDriverEntryRows(drivers: Driver[]): string {
  const sorted = [...drivers].sort(
    (a, b) => parseInt(a.permanentNumber || '0', 10) - parseInt(b.permanentNumber || '0', 10),
  );
  return sorted
    .map((driver) => {
      const name = `${driver.givenName} ${driver.familyName}`;
      return formatEntryListRow({
        number: driver.permanentNumber || '',
        flag: getFlag(driver.nationality),
        name,
        constructorId: DRIVER_TO_CONSTRUCTOR_2026[driver.driverId] || '',
      });
    })
    .join('');
}

function findEntryListSourceRow(rows: string[]): string {
  const existing = rows.find((segment) => segment.includes('Source'));
  if (existing) return '\n|-\n' + existing.trim();
  return `\n|-\n! colspan="8" align="center" |'''Source''': <ref name="EL">[https://www.fia.com/system/files/decision-document/{{lc:{{PAGENAMEE}}}}_-_entry_list.pdf {{PAGENAME}} - Entry List] (PDF). Fédération Internationale de l'Automobile.</ref>`;
}

export function updateEntryListTableIfNeeded(
  currentWikitext: string,
  expectedDrivers: Driver[],
  testDrivers: TestDriverEntry[] = [],
): { updatedWikitext: string; changed: boolean } {
  const tableInfo = extractEntryListTable(currentWikitext);
  if (!tableInfo) return { updatedWikitext: currentWikitext, changed: false };

  const rows = tableInfo.content
    .replace(/\|\}/g, '')
    .trim()
    .split(/\r?\n\|-\r?\n/);
  const raceDrivers = expectedDrivers.filter((d) => DRIVER_TO_CONSTRUCTOR_2026[d.driverId]);
  const parsedTestDrivers = parseExistingTestDriversFromRows({
    rows,
    raceDriverKeys: buildRaceDriverKeys(raceDrivers),
  });
  const combinedTestDrivers = combineEntryListTestDrivers(parsedTestDrivers, testDrivers);

  const entryListRows =
    buildRaceDriverEntryRows(raceDrivers) + buildTestDriverSectionRows(combinedTestDrivers);
  const newTable = `{| class="wikitable"
!<span title="Car number">No.</span>
!Driver
!Entrant
!Constructor
!Chassis
!Engine
!Model
!Tyre${entryListRows}${findEntryListSourceRow(rows)}
|}`;

  if (tableInfo.content.trim() === newTable.trim()) {
    return { updatedWikitext: currentWikitext, changed: false };
  }
  const updatedWikitext =
    currentWikitext.slice(0, tableInfo.start) + newTable + currentWikitext.slice(tableInfo.end);
  return { updatedWikitext, changed: true };
}
