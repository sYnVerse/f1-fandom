/**
 * Verifies practice session scraping helpers, wikitext generation, and test driver entry list logic.
 * Run: npx tsx scripts/verify-practice-sessions.ts
 */
import {
  buildPracticeSessionUrl,
  getF1comRaceId,
  mapDriverNames,
  driverNameHasGluedTla,
  stripTrailingDriverTla,
} from '../src/f1-api';
import {
  addTestDriversToEntryList,
  detectTestDriversFromFp1,
  findEntryListHeadingIndex,
  generatePracticeWikitext,
  practiceWikitextHasGluedDriverNames,
  resolveDriverTeamTemplate,
  resolveTestDriversForRace,
  shouldSkipDegradedPracticeOverwrite,
} from '../src/wikitext-generator';
import { gpPageSectionRequired } from '../src/sync-kv';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

// --- 2026 F1.com race ID resolution ---
assert(getF1comRaceId(2026, 1) === '1279', 'Round 1 Australia = 1279');
assert(getF1comRaceId(2026, 3) === '1281', 'Round 3 Japan = 1281');
assert(getF1comRaceId(2026, 4) === '1284', 'Round 4 Miami = 1284');
assert(getF1comRaceId(2026, 8) === '1288', 'Round 8 Austria = 1288');

const fp1Url = buildPracticeSessionUrl(2026, 8, 'Austrian Grand Prix', 1);
assert(
  fp1Url === 'https://www.formula1.com/en/results/2026/races/1288/austria/practice/1',
  `Unexpected practice URL: ${fp1Url}`,
);

// --- GP page section required states for practice ---
const sprintTiming = {
  hasSprint: true,
  isQualiConcluded: false,
  isSprintQualiConcluded: false,
  isSprintConcluded: false,
  isRaceConcluded: false,
  isFp1Concluded: true,
  isFp2Concluded: true,
  isFp3Concluded: true,
};

assert(
  gpPageSectionRequired('practice_results_fp1', sprintTiming),
  'FP1 required on sprint weekend',
);
assert(gpPageSectionRequired('fp1_report', sprintTiming), 'FP1 report required on sprint weekend');
assert(
  !gpPageSectionRequired('practice_results_fp2', sprintTiming),
  'FP2 not required on sprint weekend',
);
assert(
  !gpPageSectionRequired('practice_results_fp3', sprintTiming),
  'FP3 not required on sprint weekend',
);

const normalTiming = { ...sprintTiming, hasSprint: false };
assert(
  gpPageSectionRequired('practice_results_fp2', normalTiming),
  'FP2 required on normal weekend',
);
assert(
  gpPageSectionRequired('practice_results_fp3', normalTiming),
  'FP3 required on normal weekend',
);

// --- Test driver detection ---
const mainDrivers = [
  {
    driverId: 'norris',
    givenName: 'Lando',
    familyName: 'Norris',
    permanentNumber: '4',
    nationality: 'British',
    code: 'NOR',
  },
];

const fp1WithTestDriver = {
  'Lando Norris': {
    position: '1',
    number: '4',
    driverName: 'Lando Norris',
    teamName: 'McLaren',
    time: '1:23.456',
  },
  'Patricio O Ward': {
    position: '12',
    number: '98',
    driverName: 'Patricio O Ward',
    teamName: 'McLaren',
    time: '1:25.123',
  },
};

const testDrivers = detectTestDriversFromFp1(mainDrivers as any, fp1WithTestDriver);
assert(testDrivers.length === 1, 'Should detect one test driver');
assert(testDrivers[0].name === 'Patricio O Ward', 'Test driver name');
assert(testDrivers[0].constructorId === 'mclaren', 'Test driver team mapping');
assert(testDrivers[0].flag === '{{MEX}}', 'Test driver nationality flag');

// --- Entry list heading lookup (ReDoS-safe indexOf) ---
const entryListPage = `===Entry List===
{| class="wikitable"
!No.
|-
! colspan="8" align="center" |'''Source''': ref
|}`;

assert(findEntryListHeadingIndex(entryListPage) === 0, 'Should find ==Entry List==');
assert(findEntryListHeadingIndex('== Entry List ==\ncontent') === 0, 'Should find spaced variant');

const withTestDriverRows = addTestDriversToEntryList(entryListPage, testDrivers);
assert(
  withTestDriverRows.includes('!colspan="8" | [[Test Driver]]s for [[#FP1|Practice 1]]'),
  'Test driver header row with ! prefix',
);
assert(withTestDriverRows.includes('[[Patricio O Ward]]'), 'Test driver name in entry list');
assert(
  withTestDriverRows.indexOf('!colspan="8"') < withTestDriverRows.indexOf("'''Source'''"),
  'Inserted before source row',
);

const unchanged = addTestDriversToEntryList(withTestDriverRows, testDrivers);
assert(unchanged === withTestDriverRows, 'Should not duplicate existing test drivers');

// --- Practice wikitext sprint vs normal weekend ---
const practiceWikitextSprint = generatePracticeWikitext({
  drivers: mainDrivers as any,
  qualiResults: null,
  fp1: fp1WithTestDriver,
  options: { hasSprint: true },
});
assert(practiceWikitextSprint.includes('|FP1'), 'Sprint weekend includes FP1 column');
assert(!practiceWikitextSprint.includes('|FP2'), 'Sprint weekend excludes FP2 column');
assert(
  practiceWikitextSprint.includes('[[Patricio O Ward]]'),
  'Sprint practice table includes test driver',
);

const practiceWikitextNormal = generatePracticeWikitext({
  drivers: mainDrivers as any,
  qualiResults: null,
  fp1: fp1WithTestDriver,
  fp2: fp1WithTestDriver,
  options: { hasSprint: false },
});
assert(practiceWikitextNormal.includes('|FP2'), 'Normal weekend includes FP2 column');
assert(practiceWikitextNormal.includes('|FP3'), 'Normal weekend includes FP3 column');

// --- Team name fallback without quali results ---
const norrisTeam = resolveDriverTeamTemplate('norris', {});
assert(
  norrisTeam.includes('McLaren'),
  `Norris team should use roster fallback, got: ${norrisTeam}`,
);
assert(!norrisTeam.includes('Team-Placeholder'), 'Roster fallback should not use placeholder');

const qualiMap = { norris: '{{GBR}} {{McLaren-Mercedes}}' };
assert(
  resolveDriverTeamTemplate('norris', qualiMap) === qualiMap.norris,
  'Quali map takes precedence over roster fallback',
);

// OpenF1 unknown constructors must not override the season roster (Belgian GP 2026).
const unknownQualiMap = { norris: '{{Unknown-CON}}', antonelli: '{{Team-Placeholder}}' };
assert(
  resolveDriverTeamTemplate('norris', unknownQualiMap).includes('McLaren'),
  'Unknown-CON from quali must fall back to roster',
);
assert(
  resolveDriverTeamTemplate('antonelli', unknownQualiMap).includes('Mercedes'),
  'Team-Placeholder from quali must fall back to roster',
);

const practiceWithUnknownQuali = generatePracticeWikitext({
  drivers: mainDrivers as any,
  qualiResults: [
    {
      number: '4',
      position: '1',
      driver: mainDrivers[0],
      constructor: { constructorId: 'unknown', name: 'Unknown', url: '', nationality: '' },
      Q1: '1:10.000',
    },
  ] as any,
  fp1: fp1WithTestDriver,
  options: { hasSprint: true },
});
assert(
  !practiceWithUnknownQuali.includes('{{Unknown-CON}}'),
  'Practice table must not emit Unknown-CON when quali constructors are unknown',
);
assert(
  practiceWithUnknownQuali.includes('McLaren'),
  'Practice table should use roster team when quali constructor is unknown',
);

const practiceWithoutQuali = generatePracticeWikitext({
  drivers: mainDrivers as any,
  qualiResults: null,
  fp1: fp1WithTestDriver,
  options: { hasSprint: true },
});
assert(
  !practiceWithoutQuali.includes('{{Team-Placeholder}}'),
  'Practice wikitext without quali should use roster team mapping',
);
assert(practiceWithoutQuali.includes('McLaren'), 'Practice table should show McLaren for Norris');

// Non-participating test drivers (no valid time/position) must not appear in practice table
const fp1WithPhantomTestDriver = {
  ...fp1WithTestDriver,
  'Paul Aron': {
    position: '',
    number: '0',
    driverName: 'Paul Aron',
    teamName: '',
    time: '',
  },
};
const practiceNoPhantoms = generatePracticeWikitext({
  drivers: mainDrivers as any,
  qualiResults: null,
  fp1: fp1WithPhantomTestDriver,
  options: { hasSprint: true },
});
assert(
  !practiceNoPhantoms.includes('[[Paul Aron]]'),
  'Should exclude test drivers without a classified session time',
);
assert(
  practiceNoPhantoms.includes('[[Patricio O Ward]]'),
  'Should still include participating test drivers',
);

// Cached Entry List test-driver metadata must supply flags/teams when the hardcoded
// nationality map does not know the driver (Hungarian GP 2026: Herta/Aron/etc.).
const fp1UnknownNationality = {
  'Lando Norris': {
    position: '1',
    number: '4',
    driverName: 'Lando Norris',
    teamName: 'McLaren',
    time: '1:23.456',
  },
  'Colton Herta': {
    position: '15',
    number: '50',
    driverName: 'Colton Herta',
    teamName: '',
    time: '1:26.100',
  },
};
const cachedHerta: import('../src/wikitext-generator').TestDriverEntry[] = [
  {
    number: '50',
    name: 'Colton Herta',
    flag: '{{USA}}',
    constructorId: 'cadillac',
  },
];
const practiceWithCachedFlags = generatePracticeWikitext({
  drivers: mainDrivers as any,
  qualiResults: null,
  fp1: fp1UnknownNationality,
  options: { hasSprint: true, testDrivers: cachedHerta },
});
assert(
  practiceWithCachedFlags.includes('{{USA}} [[Colton Herta]]'),
  'Cached test driver flag must appear in practice table',
);
assert(
  practiceWithCachedFlags.includes('{{Cadillac-Ferrari}}') ||
    practiceWithCachedFlags.includes('Cadillac'),
  'Cached test driver team must use getTeamTemplate-style constructor (same as race drivers)',
);
assert(
  !practiceWithCachedFlags.includes('{{FIA}} [[Colton Herta]]'),
  'Must not fall back to FIA flag when cache has a real flag',
);

// F1.com glued TLAs must resolve to clean wiki names + cached flags
const fp1GluedTla = {
  'Lando NorrisNOR': {
    position: '1',
    number: '4',
    driverName: 'Lando NorrisNOR',
    teamName: 'McLaren',
    time: '1:23.456',
  },
  'Paul AronARO': {
    position: '18',
    number: '61',
    driverName: 'Paul AronARO',
    teamName: 'Audi',
    time: '1:27.200',
  },
};
const cachedAron: import('../src/wikitext-generator').TestDriverEntry[] = [
  { number: '61', name: 'Paul Aron', flag: '{{EST}}', constructorId: 'sauber' },
];
const practiceGlued = generatePracticeWikitext({
  drivers: mainDrivers as any,
  qualiResults: null,
  fp1: fp1GluedTla,
  options: { hasSprint: true, testDrivers: cachedAron },
});
assert(
  practiceGlued.includes('[[Paul Aron]]'),
  'Glued TLA must be stripped from test driver wiki link',
);
assert(!practiceGlued.includes('[[Paul AronARO]]'), 'Must not emit glued TLA wiki link');
assert(
  practiceGlued.includes('{{EST}} [[Paul Aron]]'),
  'Cache lookup must match despite glued TLA on session name',
);
assert(
  practiceGlued.includes('{{Sauber-Ferrari}}') || practiceGlued.includes('Sauber'),
  'Test driver team must use getTeamTemplate style like race drivers',
);

assert(driverNameHasGluedTla('Paul AronARO'), 'Detect Paul AronARO');
assert(!driverNameHasGluedTla('Paul Aron'), 'Clean name has no glued TLA');
assert(stripTrailingDriverTla('Paul AronARO') === 'Paul Aron', 'Strip AronARO');
assert(
  stripTrailingDriverTla('Leonardo FornaroliFOR') === 'Leonardo Fornaroli',
  'Strip FornaroliFOR',
);

const mappedGlued = mapDriverNames(
  {
    'Paul AronARO': {
      position: '18',
      number: '61',
      driverName: 'Paul AronARO',
      teamName: 'Audi',
      time: '1:27.200',
    },
    'Lando NorrisNOR': {
      position: '1',
      number: '4',
      driverName: 'Lando NorrisNOR',
      teamName: 'McLaren',
      time: '1:23.456',
    },
  },
  mainDrivers as any,
);
assert(
  mappedGlued['Paul Aron']?.driverName === 'Paul Aron',
  'mapDriverNames strips test-driver TLA',
);
assert(
  mappedGlued['Lando Norris']?.driverName === 'Lando Norris',
  'mapDriverNames strips race-driver TLA',
);
assert(!mappedGlued['Paul AronARO'], 'Glued key must not remain after mapping');

assert(
  practiceWikitextHasGluedDriverNames('{{EST}} [[Paul AronARO]]'),
  'Wikitext glued-name detector',
);
assert(
  !practiceWikitextHasGluedDriverNames('{{EST}} [[Paul Aron]]'),
  'Clean wikitext is not glued',
);

const healthyExisting = `===Practice Results===
{| class="wikitable"
|-
| {{EST}} [[Paul Aron]]
| {{GBR}} {{McLaren-Mercedes}}
|}`;
const degradedNew = `===Practice Results===
{| class="wikitable"
|-
| {{FIA}} [[Paul AronARO]]
| {{Unknown-CON}}
|}`;
assert(
  shouldSkipDegradedPracticeOverwrite(healthyExisting, degradedNew, {
    usedF1comFallback: true,
    rawHadGluedTlas: true,
  }),
  'Must skip overwrite when new practice table has glued TLAs',
);
assert(
  !shouldSkipDegradedPracticeOverwrite(healthyExisting, practiceGlued, {
    usedF1comFallback: true,
    rawHadGluedTlas: true,
  }),
  'Must allow overwrite when new table is clean after TLA strip',
);

// Jolpica lists FP1 test drivers in the round driver entry; they must still appear in practice results
const fp1TestDriverOnJolpicaList = {
  driverId: 'ayumu_iwasa',
  givenName: 'Ayumu',
  familyName: 'Iwasa',
  permanentNumber: '90',
  nationality: 'Japanese',
  code: 'IWA',
  url: '',
  dateOfBirth: '',
};
const driversWithJolpicaTestDriver = [...(mainDrivers as any[]), fp1TestDriverOnJolpicaList];
const fp1WithIwasa = {
  ...fp1WithTestDriver,
  'Ayumu Iwasa': {
    position: '15',
    number: '90',
    driverName: 'Ayumu Iwasa',
    teamName: 'Racing Bulls',
    time: '1:09.637',
  },
};
const practiceWithJolpicaTestDriver = generatePracticeWikitext({
  drivers: driversWithJolpicaTestDriver,
  qualiResults: null,
  fp1: fp1WithIwasa,
  options: { hasSprint: true },
});
assert(
  practiceWithJolpicaTestDriver.includes('[[Ayumu Iwasa]]'),
  'FP1 test driver should appear even when listed in Jolpica drivers',
);
assert(
  practiceWithJolpicaTestDriver.includes('1:09.637'),
  'FP1 test driver should keep classified session time',
);

const resolvedAustriaStyle = resolveTestDriversForRace(driversWithJolpicaTestDriver as any, {
  fp1: fp1WithIwasa,
});
assert(
  resolvedAustriaStyle.some((td) => td.name === 'Ayumu Iwasa'),
  'FP1 resolver should include Iwasa',
);
assert(
  resolvedAustriaStyle.some((td) => td.name === 'Patricio O Ward'),
  'Without PDF, FP1 participants should be included',
);

// With PDF present, membership follows the PDF (not prior-round Jolpica / extra FP1 names)
const austriaPdf = `
In addition to the list of cars and drivers eligible to take part in the event the following drivers may also take part in FP1
190 IWA Ayumu Iwasa JPN Visa Cash App Racing Bulls F1 Team Racing Bulls Red Bull Ford
`;
const resolvedWithPdf = resolveTestDriversForRace(driversWithJolpicaTestDriver as any, {
  pdfText: austriaPdf,
  fp1: fp1WithIwasa,
});
assert(
  resolvedWithPdf.length === 1 && resolvedWithPdf[0].name === 'Ayumu Iwasa',
  'PDF membership should exclude FP1-only O Ward',
);
assert(resolvedWithPdf[0].number === '90', 'PDF should normalize FP1 car number');

console.log('verify-practice-sessions: all assertions passed');
