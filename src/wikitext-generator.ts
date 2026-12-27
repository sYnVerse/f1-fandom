import {
  Driver,
  RaceResult,
  QualifyingResult,
  DriverStanding,
  ConstructorStanding,
  ScheduleRace,
} from './f1-api';
import { DRIVER_TO_CONSTRUCTOR_2026 } from './season-roster-2026';
import {
  sanitizeConstructorTemplateName,
  sanitizeWikiLinkText,
  sanitizeWikiNumber,
  sanitizeWikiPlain,
  sanitizeWikiTimeOrStatus,
} from './wikitext-sanitize';
import {
  buildRaceDriverEntryRows,
} from './wikitext-entry-list';

export {
  TEAM_DETAILS_2026,
  addTestDriversToCareerResults,
  addTestDriversToEntryList,
  buildRaceDriverKeys,
  buildTestDriverNameKeys,
  canonicalizeTestDriverWikiName,
  detectTestDriversFromFp1,
  detectTestDriversFromJolpica,
  detectTestDriversFromPdf,
  extractEntryListTable,
  extractTestDriversFromCareerResults,
  findEntryListHeadingIndex,
  getTeamEntryDetails,
  isKnownTestDriver,
  isRaceDriver,
  isWeakTestDriverList,
  lookupTestDriverEntry,
  lookupTestDriverNationality,
  normalizeDriverNameKey,
  resolveTestDriversForRace,
  teamNameToConstructorId,
  testDriverEntryCompleteness,
  updateEntryListTableIfNeeded,
} from './wikitext-entry-list';
export type { TeamEntryDetails, TestDriverEntry } from './wikitext-entry-list';

export {
  extractPracticeResultsSection,
  generatePracticeWikitext,
  practiceWikitextHasGluedDriverNames,
  shouldSkipDegradedPracticeOverwrite,
} from './wikitext-practice';

function safeTime(value: unknown): string {
  return sanitizeWikiTimeOrStatus(value);
}

const FLAGS: Record<string, string> = {
  British: '{{GBR}}',
  Dutch: '{{NED}}',
  Finnish: '{{FIN}}',
  French: '{{FRA}}',
  Spanish: '{{ESP}}',
  Japanese: '{{JPN}}',
  German: '{{GER}}',
  Mexican: '{{MEX}}',
  Canadian: '{{CAN}}',
  Monegasque: '{{MCO}}',
  Australian: '{{AUS}}',
  Italian: '{{ITA}}',
  Russian: '{{RAF}}',
  Chinese: '{{CHN}}',
  Thai: '{{THA}}',
  Brazilian: '{{BRA}}',
  Belgian: '{{BEL}}',
  Danish: '{{DEN}}',
  Indonesian: '{{INA}}',
  Swedish: '{{SWE}}',
  Polish: '{{POL}}',
  American: '{{USA}}',
  'New Zealander': '{{NZL}}',
  Argentine: '{{ARG}}',
};

export function getFlag(nationality: string): string {
  return FLAGS[sanitizeWikiPlain(nationality, 40)] || '{{NoFlag}}';
}

/** Build a sanitized driver wikilink from API name parts. */
export function formatDriverWikiLink(
  givenName: string,
  familyName: string,
  nationality?: string
): string {
  const given = sanitizeWikiLinkText(givenName);
  const family = sanitizeWikiLinkText(familyName);
  const display = [given, family].filter(Boolean).join(' ') || 'Unknown';
  const link = `[[${display}]]`;
  return nationality ? `${getFlag(nationality)} ${link}` : link;
}

export function getNationalityCode(nationality: string): string {
  const match = (FLAGS[nationality] || '').match(/\{\{([A-Z]{3})\}\}/);
  return match ? match[1] : '';
}

const CONSTRUCTORS: Record<string, string> = {
  mercedes: '{{GER}} {{Mercedes-CON}}',
  red_bull: '{{AUT}} {{Red Bull-CON}}',
  aston_martin: '{{GBR}} {{Aston Martin-Honda}}',
  ferrari: '{{ITA}} {{Ferrari-CON}}',
  haas: '{{USA}} {{Haas-Ferrari}}',
  williams: '{{GBR}} {{Williams-Mercedes}}',
  alphatauri: '{{ITA}} {{AlphaTauri-Red Bull}}',
  alpine: '{{FRA}} {{Alpine-Mercedes}}',
  mclaren: '{{GBR}} {{McLaren-Mercedes}}',
  alfa: '{{SUI}} {{Alfa Romeo-Ferrari}}',
  racing_point: '{{GBR}} {{Racing Point-BWT Mercedes}}',
  renault: '{{FRA}} {{Renault-CON}}',
  sauber: '{{SUI}} {{Sauber-Ferrari}}',
  rb: '{{ITA}} {{Racing Bulls-CON}}',
  cadillac: '{{USA}} {{Cadillac-Ferrari}}',
  audi: '{{SUI}} {{Audi-CON}}',
};

const STATUSES: Record<string, string> = {
  R: '{{abbr|Ret|Retired}}',
  D: '{{abbr|DSQ|Disqualified}}',
  W: '{{abbr|DNS|Did not start}}',
};

function isMissingConstructor(id: string, constructorName: string): boolean {
  return !id || id === 'unknown' || !constructorName || constructorName === 'Unknown';
}

export function getTeamTemplate(constructorId: string, constructorName: string): string {
  const id = String(constructorId || '').toLowerCase();
  if (CONSTRUCTORS[id]) return CONSTRUCTORS[id];
  if (isMissingConstructor(id, constructorName)) return '{{Team-Placeholder}}';
  const safeName = sanitizeConstructorTemplateName(constructorName);
  return safeName ? `{{${safeName}-CON}}` : '{{Team-Placeholder}}';
}

/** True when a team template is usable (not a placeholder / Unknown-CON). */
export function isUsableTeamTemplate(template: string | undefined | null): boolean {
  if (!template) return false;
  return !template.includes('Unknown-CON') && !template.includes('Team-Placeholder');
}

/** Resolve a driver's team wikitext, preferring valid quali data then the season roster map. */
export function resolveDriverTeamTemplate(
  driverId: string,
  qualiTeamMap: Record<string, string>
): string {
  const fromQuali = qualiTeamMap[driverId];
  if (isUsableTeamTemplate(fromQuali)) return fromQuali;
  const constructorId = DRIVER_TO_CONSTRUCTOR_2026[driverId];
  return constructorId ? getTeamTemplate(constructorId, constructorId) : '{{Team-Placeholder}}';
}

function parseSeconds(value: string): number {
  if (!value.includes(':')) return parseFloat(value);
  const [mins, secs] = value.split(':');
  return parseInt(mins, 10) * 60 + parseFloat(secs);
}

// Convert time differential (e.g. +0.087s) to absolute based on a base time
export function convertTimeDifferentialToAbsolute(baseTime: string, differential: string): string {
  if (!differential || !baseTime) return differential;
  const diffSeconds = parseFloat(differential.replace('+', '').replace('s', '').trim());
  const baseTotalSeconds = parseSeconds(baseTime);
  if (isNaN(diffSeconds) || isNaN(baseTotalSeconds)) return differential;

  const total = baseTotalSeconds + diffSeconds;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes <= 0) return seconds.toFixed(3);
  const formattedSecs = seconds.toLocaleString('en-US', {
    minimumIntegerDigits: 2,
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  });
  return `${minutes}:${formattedSecs}`;
}

// Calculate 107% time
export function calculate107Time(time: string): string {
  if (!time || !time.includes(':')) return time;
  const totalSeconds = parseSeconds(time) * 1.07;
  return `${Math.floor(totalSeconds / 60)}:${(totalSeconds % 60).toFixed(3)}`;
}

export function timeToSeconds(t: string): number {
  return !t || t === 'nan' ? Infinity : parseSeconds(t);
}

// Generate GRID results wikitext
export function generateGridWikitext(qualifyingResults: QualifyingResult[]): string {
  const lines = qualifyingResults.map(q => {
    const name = `${sanitizeWikiLinkText(q.driver.givenName)} ${sanitizeWikiLinkText(q.driver.familyName)}`;
    const lastName = sanitizeWikiLinkText(q.driver.familyName);
    return `| ${getFlag(q.driver.nationality)} ${sanitizeWikiNumber(q.number)}. [[${name}|${lastName}]]`;
  });
  return [
    '===Grid===',
    '<div class="mw-customtoggle-Grid wds-button wds-is-secondary">Show Grid</div>',
    '<div class="mw-collapsible mw-collapsed" id="mw-customcollapsible-Grid">',
    '{{Grid/2-2/34r',
    ...lines,
    '}}</div>',
  ].join('\n');
}

interface QualifyingFormatConfig {
  heading: string;
  introLabel: string;
  segmentPrefix: 'Q' | 'SQ';
  segmentTitle: 'Qualifying' | 'Sprint Qualifying';
  refName: 'QR' | 'SQR';
  pdfSuffix: string;
  pdfLabel: string;
  emptyMessage: string;
}

const QUALI_CONFIG: QualifyingFormatConfig = {
  heading: '===Qualifying Results===',
  introLabel: 'qualifying',
  segmentPrefix: 'Q',
  segmentTitle: 'Qualifying',
  refName: 'QR',
  pdfSuffix: 'final_qualifying_classification.pdf',
  pdfLabel: 'Final Qualifying Classification',
  emptyMessage: 'No qualifying data available.',
};

const SPRINT_QUALI_CONFIG: QualifyingFormatConfig = {
  heading: '====Sprint Qualifying Results====',
  introLabel: 'Sprint Qualifying',
  segmentPrefix: 'SQ',
  segmentTitle: 'Sprint Qualifying',
  refName: 'SQR',
  pdfSuffix: 'final_sprint_qualifying_classification.pdf',
  pdfLabel: 'Final Sprint Qualifying Classification',
  emptyMessage: 'No sprint qualifying data available.',
};

interface QualifyingMeta {
  totalDrivers: number;
  q3Count: number;
  q2ElimCount: number;
  q1ElimCount: number;
  sortQ1: QualifyingResult[];
  sortQ2: QualifyingResult[];
  fastestQ1Number: string;
  fastestQ2Number: string;
  oneZeroSevenBase: string;
}

function computeQualifyingMeta(results: QualifyingResult[]): QualifyingMeta {
  const totalDrivers = results.length;
  const q3Count = Math.min(10, totalDrivers);
  const q2ElimCount = Math.max(0, Math.floor((totalDrivers - q3Count) / 2));
  const q1ElimCount = Math.max(0, totalDrivers - q3Count - q2ElimCount);
  const sortQ1 = [...results].sort((a, b) => timeToSeconds(a.Q1) - timeToSeconds(b.Q1));
  const sortQ2 = [...results].sort((a, b) => timeToSeconds(a.Q2 || '') - timeToSeconds(b.Q2 || ''));
  const fastestQ1 = sortQ1.find(q => q.Q1 && q.Q1 !== 'nan');
  const fastestQ2 = sortQ2.find(q => q.Q2 && q.Q2 !== 'nan');
  return {
    totalDrivers,
    q3Count,
    q2ElimCount,
    q1ElimCount,
    sortQ1,
    sortQ2,
    fastestQ1Number: fastestQ1?.number ?? '',
    fastestQ2Number: fastestQ2?.number ?? '',
    oneZeroSevenBase: fastestQ1?.Q1 ?? '',
  };
}

function formatSegmentTimeCell(time: string | undefined, isFastest: boolean): string {
  if (!time || time === 'nan') return '\n| ';
  const safe = safeTime(time);
  return isFastest ? `\n| '''${safe}'''` : `\n| ${safe}`;
}

interface SegmentCellArgs {
  row: number;
  q: QualifyingResult;
  pos: string;
  number: string;
  meta: QualifyingMeta;
}

function formatQ1Cells(args: SegmentCellArgs, q2Cutoff: number): string {
  const { row, q, pos, number, meta } = args;
  const q1Pos = row >= q2Cutoff ? pos : String(meta.sortQ1.findIndex(x => x.number === number) + 1);
  const timeText = meta.fastestQ1Number === number ? `'''${safeTime(q.Q1)}'''` : safeTime(q.Q1 || '');
  return `\n! ${q1Pos}\n| ${timeText}`;
}

function formatQ2Cells(args: SegmentCellArgs, q2Cutoff: number): string {
  const { row, q, pos, number, meta } = args;
  if (row === q2Cutoff) {
    return `\n! rowspan="${meta.q1ElimCount}" |\n| rowspan="${meta.q1ElimCount}" |\n! rowspan="${meta.q1ElimCount}" |\n| rowspan="${meta.q1ElimCount}" |`;
  }
  if (row >= q2Cutoff) return '';
  const q2Pos = row >= meta.q3Count ? pos : String(meta.sortQ2.findIndex(x => x.number === number) + 1);
  return `\n! ${q2Pos}${formatSegmentTimeCell(q.Q2, meta.fastestQ2Number === number)}`;
}

function formatQ3Cells(args: SegmentCellArgs): string {
  const { row, q, pos, meta } = args;
  if (row === meta.q3Count) {
    return `\n! rowspan="${meta.q2ElimCount}" |\n| rowspan="${meta.q2ElimCount}" |`;
  }
  if (row >= meta.q3Count) return '';
  return `\n! ${pos}${formatSegmentTimeCell(q.Q3, row === 0)}`;
}

function renderQualiSegmentCells(args: SegmentCellArgs): string {
  const q2Cutoff = args.meta.q3Count + args.meta.q2ElimCount;
  return formatQ1Cells(args, q2Cutoff) + formatQ2Cells(args, q2Cutoff) + formatQ3Cells(args);
}

function renderQualifyingTable(results: QualifyingResult[], cfg: QualifyingFormatConfig): string {
  if (results.length === 0) return cfg.emptyMessage;
  const meta = computeQualifyingMeta(results);
  const p = cfg.segmentPrefix;
  const t = cfg.segmentTitle;

  let output = `${cfg.heading}
The full ${cfg.introLabel} results for the '''{{PAGENAME}}''' are outlined below:

{|class="wikitable" width=100% style="font-size:77%"
! rowspan=2 width=4% | <span style="cursor:help" title="Position">Pos.</span>
! rowspan=2 width=5% | <span style="cursor:help" title="Car Number">No.</span>
! rowspan=2 width=23% | Driver
! rowspan=2 width=23% | Team
| rowspan=${meta.totalDrivers + 6} width=1px |
! colspan=2 width=13% | <span style="cursor:help" title="${t} 1">${p}1</span>
| rowspan=${meta.totalDrivers + 6} width=1px |
! colspan=2 width=13% | <span style="cursor:help" title="${t} 2">${p}2</span>
| rowspan=${meta.totalDrivers + 6} width=1px |
! colspan=2 width=13% | <span style="cursor:help" title="${t} 3">${p}3</span>
! rowspan=2 width=5% | Grid
|-
! width=4% | <span style="cursor:help" title="Position">Pos.</span>
! width=9% | Time
! width=4% | <span style="cursor:help" title="Position">Pos.</span>
! width=9% | Time
! width=4% | <span style="cursor:help" title="Position">Pos.</span>
! width=9% | Time`;

  for (let row = 0; row < meta.totalDrivers; row++) {
    const q = results[row];
    const number = sanitizeWikiNumber(q.number);
    const pos = sanitizeWikiNumber(q.position);
    const isDropLine = row === meta.q3Count || row === meta.q3Count + meta.q2ElimCount;
    output += isDropLine
      ? '\n|-\n|colspan=14 style="border-bottom:hidden"|\n|-\n|colspan=14|\n|-'
      : '\n|-';
    output += `\n! ${pos}\n| align=center | ${number}`;
    output += `\n| ${formatDriverWikiLink(q.driver.givenName, q.driver.familyName, q.driver.nationality)}`;
    output += `\n| ${getTeamTemplate(q.constructor.constructorId, q.constructor.name)}`;
    output += renderQualiSegmentCells({ row, q, pos, number, meta });
    output += `\n! ${pos}`;
  }

  return `${output}\n|-
! colspan=14 | [[107% Time]]: ${calculate107Time(meta.oneZeroSevenBase)}
|-
! colspan=14 | Source:<ref name=${cfg.refName}>[https://www.fia.com/system/files/decision-document/{{lc:{{PAGENAMEE}}}}_-_${cfg.pdfSuffix} {{PAGENAME}} - ${cfg.pdfLabel}] (PDF). Fédération Internationale de l'Automobile.</ref>
|}
*'''Bold''' indicates the fastest driver's time in each session.`;
}

// Generate QUALIFYING results wikitext
export function generateQualifyingWikitext(qualifyingResults: QualifyingResult[]): string {
  return renderQualifyingTable(qualifyingResults, QUALI_CONFIG);
}

/** True when qualifying wikitext includes at least one lap time (m:ss.mmm). */
export function qualifyingWikitextHasLapTimes(wikitext: string | null | undefined): boolean {
  return Boolean(wikitext && /\d+:\d{2}\.\d{3}/.test(wikitext));
}

// Generate SPRINT QUALIFYING results wikitext
export function generateSprintQualifyingWikitext(qualifyingResults: QualifyingResult[]): string {
  return renderQualifyingTable(qualifyingResults, SPRINT_QUALI_CONFIG);
}

const RACE_FL_POINT_TOTALS = new Set(['26', '19', '16', '13', '11', '9', '7', '5', '3']);

interface RacePointsCellArgs {
  points: string;
  pos: string;
  rowIdx: number;
  totalRows: number;
  isSprint: boolean;
}

function renderRacePointsCell(args: RacePointsCellArgs): string {
  if (args.points !== '0') {
    const hasFlBonus = !args.isSprint && (RACE_FL_POINT_TOTALS.has(args.points) || (args.points === '2' && args.pos === '10'));
    return hasFlBonus
      ? `\n! ${args.points}<sup>{{abbr|[[Fastest Lap|FL]]|+1 point for achieving the fastest lap}}</sup>`
      : `\n! ${args.points}`;
  }
  const zeroCutoff = args.isSprint ? 8 : 10;
  return args.rowIdx === zeroCutoff ? `\n! rowspan=${args.totalRows - zeroCutoff} |` : '';
}

function renderRaceResultRow(y: RaceResult, rowIdx: number, totalRows: number, isSprint: boolean): string {
  const pos = sanitizeWikiNumber(y.position);
  const gridVal = y.grid === '0' ? '{{abbr|PL|Pit Lane}}' : y.grid;
  const timeVal = y.Time ? y.Time.time : y.status;
  return [
    `\n|-\n! ${STATUSES[pos] || pos}`,
    `\n| align=center | ${sanitizeWikiNumber(y.number)}`,
    `\n| ${formatDriverWikiLink(y.driver.givenName, y.driver.familyName, y.driver.nationality)}`,
    `\n| ${getTeamTemplate(y.constructor.constructorId, y.constructor.name)}`,
    `\n| ${y.laps}\n| ${timeVal}\n| ${gridVal}`,
    renderRacePointsCell({ points: y.points, pos, rowIdx, totalRows, isSprint }),
  ].join('');
}

// Generate RACE or SPRINT results wikitext
export function generateRaceWikitext(results: RaceResult[], isSprint = false): string {
  if (results.length === 0) return `No ${isSprint ? 'sprint' : 'race'} data available.`;

  const heading = isSprint ? '===Sprint Results===' : '===Results===';
  const label = isSprint ? 'Sprint' : 'race';
  const rows = results.map((y, idx) => renderRaceResultRow(y, idx, results.length, isSprint)).join('');
  const ref = isSprint
    ? '<ref name="SR">[https://www.fia.com/system/files/decision-document/{{lc:{{PAGENAMEE}}}}_-_final_sprint_classification.pdf {{PAGENAME}} - Final Sprint Classification] (PDF). Fédération Internationale de l\'Automobile.</ref>'
    : '<ref name="RR">[https://www.fia.com/system/files/decision-document/{{lc:{{PAGENAMEE}}}}_-_final_race_classification.pdf {{PAGENAME}} - Final Race Classification] (PDF). Fédération Internationale de l\'Automobile.</ref>';
  return `${heading}
The full ${label} results for the '''{{PAGENAME}}''' are outlined below:
{| class="wikitable"
! <span style="cursor:help;" title=" Position">Pos.</span>
! <span style="cursor:help;" title=" Car number">No.</span>
! Driver
! Constructor
! <span style="cursor:help;" title=" Laps completed">Laps</span>
! <span style="cursor:help;" title=" Time for winner, time or number laps behind leader or reason for retirement">Time/Retired</span>
! <span style="cursor:help;" title=" Grid position">Grid</span>
! <span style="cursor:help;" title=" Points gained from race">Points</span>${rows}\n|-\n! colspan="8" | Source:${ref}\n|}`;
}

function buildPrevPositionMap<T>(items: T[] | null, getId: (item: T) => string, getPos: (item: T) => string): Record<string, number> {
  const map: Record<string, number> = {};
  for (const item of items ?? []) map[getId(item)] = parseInt(getPos(item), 10);
  return map;
}

function formatStandingDelta(currentPos: number, prevPos: number | undefined): string {
  if (prevPos === undefined || currentPos === prevPos) return '{{X}}';
  return currentPos < prevPos ? `{{+}}${prevPos - currentPos}` : `{{-}}${currentPos - prevPos}`;
}

const STANDING_ORDINALS: Record<string, string> = {
  '1': '{{1st}}',
  '2': '{{2nd}}',
  '3': '{{3rd}}',
  '21': '21st',
  '22': '22nd',
  '23': '23rd',
};

function renderStandingRow(pos: string, label: string, points: string, delta: string): string {
  const posCell = STANDING_ORDINALS[pos] ?? `${pos}th`;
  const bold = pos === '1';
  const labelCell = bold ? `'''${label}'''` : label;
  const ptsCell = bold ? `'''${points}'''` : points;
  return `|-\n| ${posCell}\n| ${labelCell}\n| ${ptsCell}\n| ${delta}\n`;
}

// Generate STANDINGS results wikitext
export function generateStandingsWikitext(
  currentDrivers: DriverStanding[],
  prevDrivers: DriverStanding[] | null,
  currentConstructors: ConstructorStanding[],
  prevConstructors: ConstructorStanding[] | null
): string {
  const prevDriverPos = buildPrevPositionMap(prevDrivers, d => d.Driver.driverId, d => d.position);
  const prevConstPos = buildPrevPositionMap(prevConstructors, c => c.Constructor.constructorId, c => c.position);

  const driverRows = currentDrivers.map(ds => {
    const label = formatDriverWikiLink(ds.Driver.givenName, ds.Driver.familyName, ds.Driver.nationality);
    const delta = prevDrivers ? formatStandingDelta(parseInt(ds.position, 10), prevDriverPos[ds.Driver.driverId]) : '{{X}}';
    return renderStandingRow(ds.position, label, ds.points, delta);
  }).join('');

  const constRows = currentConstructors.map(cs => {
    const label = getTeamTemplate(cs.Constructor.constructorId, cs.Constructor.name);
    const delta = prevConstructors ? formatStandingDelta(parseInt(cs.position, 10), prevConstPos[cs.Constructor.constructorId]) : '{{X}}';
    return renderStandingRow(cs.position, label, cs.points, delta);
  }).join('');

  return `==Standings==

{{Col-begin}}
{{Col-2}}
{|class="wikitable" style="width:88%"
! colspan=4|Drivers' World Championship
|-
! <span style="cursor:help" title="Position">Pos.</span>
! Driver
! <span style="cursor:help" title="Points">Pts.</span>
! +/-
${driverRows}|}
{{Col-2}}
{|class="wikitable" style="width:85%"
! colspan=4|Constructors' World Championship
|-
! <span style="cursor:help" title="Position">Pos.</span>
! Team
! <span style="cursor:help" title="Points">Pts.</span>
! +/-
${constRows}|}
{{Col-end}}`;
}

const COUNTRY_FLAGS: Record<string, string> = {
  Australia: 'AUS',
  Bahrain: 'BHR',
  'Saudi Arabia': 'SAU',
  Japan: 'JPN',
  China: 'CHN',
  'United States': 'USA',
  USA: 'USA',
  Miami: 'USA',
  Italy: 'ITA',
  Monaco: 'MCO',
  Canada: 'CAN',
  Spain: 'ESP',
  Austria: 'AUT',
  'United Kingdom': 'GBR',
  UK: 'GBR',
  'Great Britain': 'GBR',
  Hungary: 'HUN',
  Belgium: 'BEL',
  Netherlands: 'NED',
  Azerbaijan: 'AZE',
  Singapore: 'SGP',
  Mexico: 'MEX',
  Brazil: 'BRA',
  'Las Vegas': 'USA',
  Qatar: 'QAT',
  'Abu Dhabi': 'ARE',
  UAE: 'ARE',
};

const MONTHS_FULL = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const MONTHS_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

function getOrdinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function formatDateRange(sundayDateStr: string): string {
  const sunday = new Date(sundayDateStr);
  if (isNaN(sunday.getTime())) return sundayDateStr;
  const friday = new Date(sunday);
  friday.setUTCDate(friday.getUTCDate() - 2);
  const fDay = friday.getUTCDate();
  const fMonth = MONTHS_FULL[friday.getUTCMonth()];
  const sDay = sunday.getUTCDate();
  const sMonth = MONTHS_FULL[sunday.getUTCMonth()];
  const year = sunday.getUTCFullYear();
  return fMonth === sMonth
    ? `[[${fMonth} ${fDay}|${fDay}]] to [[${fMonth} ${sDay}|${sDay} ${sMonth}]] ${year}`
    : `[[${fMonth} ${fDay}|${fDay} ${fMonth}]] to [[${sMonth} ${sDay}|${sDay} ${sMonth}]] ${year}`;
}

function formatDateString(dateStr: string): string {
  const d = new Date(dateStr);
  return isNaN(d.getTime()) ? dateStr : `${MONTHS_FULL[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function buildBlankGpInfobox(race: ScheduleRace, sponsorName: string, isSprint: boolean): string {
  const round = parseInt(race.round, 10);
  const header = isSprint ? '{{Infobox Sprint Race' : '{{Infobox_Race';
  const sprintFields = isSprint
    ? '\n| sprintpole = \n| sprintpoleteam = \n| sprintpoletime = \n| sprintwinner = \n| sprintsecond = \n| sprintthird = '
    : '';
  return `${header}
| flag = ${COUNTRY_FLAGS[race.Circuit.Location.country] || ''}
| number = 
| race = ${round}
| season = ${race.season}
| date = ${formatDateString(race.date)}
| officialname = ${sponsorName}
| circuit = ${race.Circuit.circuitName}
| circuittype = 
| location = ${race.Circuit.Location.locality}, ${race.Circuit.Location.country}
| lapdistance = 
| laps = 
| image = ${sprintFields}
| pole = 
| polenation = 
| poleteam = 
| fastestlap = 
| fastestlapnumber = 
| fastestlapdriver = 
| fastestlapnation = 
| fastestlapteam = 
| winner = 
| winnernation = 
| second = 
| secondnation = 
| third = 
| thirdnation = 
}}`;
}

export function generateBlankGPWikitext(race: ScheduleRace, drivers: Driver[], officialName?: string | null): string {
  const round = parseInt(race.round, 10);
  const roundText = round === 1 ? 'opening' : getOrdinal(round);
  const sponsorName = officialName || `Formula 1 [Sponsor] ${race.raceName} ${race.season}`;
  const isSprint = Boolean(race.Sprint);
  const entryListRows = buildRaceDriverEntryRows(drivers);
  const weatherTemplate = isSprint
    ? `{{WeatherSprint/2023\n| fp1 = \n| quali = \n| Sprint_shootout = \n| sprint = \n| race = \n}}`
    : '{{Weather|fp1=|fp2=|fp3=|qualification=|race=}}';
  const practiceSection = isSprint
    ? `== Practice ==\n=== FP1 ===\n\n=== Practice Results ===\n\n== Sprint ==\n=== Sprint Qualifying ===\n==== Sprint Qualifying Results ====\n\n==== Sprint Grid ====\n\n=== Sprint Report ===\n\n=== Sprint Results ===`
    : `== Practice Overview ==\n=== FP1 ===\n\n=== FP2 ===\n\n=== FP3 ===\n\n=== Practice Results ===`;

  return `${buildBlankGpInfobox(race, sponsorName, isSprint)}The '''${race.season} ${race.raceName}''', officially known as the '''${sponsorName}''', is scheduled to be the ${roundText} race of the [[${race.season} Formula One Season|${race.season} FIA Formula One World Championship]]. The event will take place from ${formatDateRange(race.date)} at the [[${race.Circuit.circuitName}]] in ${race.Circuit.Location.locality}, ${race.Circuit.Location.country}.
__TOC__
{{Clear}}

==Background==
${weatherTemplate}{{AvailableTyres/2023|H=|M=|S=}}
{{Clear}}
===Entry List===
The full entry for the '''{{PAGENAME}}''' is outlined below:
{| class="wikitable"
!<span title="Car number">No.</span>
!Driver
!Entrant
!Constructor
!Chassis
!Engine
!Model
!Tyre${entryListRows}
|-
! colspan="8" align="center" |'''Source''': <ref name="EL">[https://www.fia.com/system/files/decision-document/{{lc:{{PAGENAMEE}}}}_-_entry_list.pdf {{PAGENAME}} - Entry List] (PDF). Fédération Internationale de l'Automobile.</ref>
|}

${practiceSection}

== Qualifying ==
=== Q1 ===

=== Q2 ===

=== Q3 ===

=== Qualifying Results ===

==== Starting Grid ====

== Race ==

=== Race Results ===

== Standings ==

== Milestones ==

== References ==
Images and Videos:
References:
<references />

{{${race.raceName}}}

[[Category:${race.raceName}]]
[[Category:${race.season} Grands Prix]]`;
}

export interface EventInfo {
  year: string;
  name: string;
  fullName: string;
  dateRangeDesktop: string;
  dateRangeMobile: string;
  startTime: Date;
  endTime: Date;
}

function formatMonthDayRange(startDateStr: string, endDateStr: string, months: string[]): string {
  const [, sm, sd] = startDateStr.split('-').map(Number);
  const [, em, ed] = endDateStr.split('-').map(Number);
  if (startDateStr === endDateStr) return `${months[sm - 1]} ${sd}`;
  return `${months[sm - 1]} ${sd} - ${months[em - 1]} ${ed}`;
}

export function formatDesktopDate(startDateStr: string, endDateStr: string): string {
  return formatMonthDayRange(startDateStr, endDateStr, MONTHS_FULL);
}

export function formatMobileDate(startDateStr: string, endDateStr: string): string {
  return formatMonthDayRange(startDateStr, endDateStr, MONTHS_SHORT);
}

function renderDesktopEvents(prev: EventInfo | null, latest: EventInfo | null, next: EventInfo | null, latestLabel: string): string {
  const lines = ['<!-- Desktop -->', '<div class="news-events hidden">'];
  if (prev) lines.push(`:'''Previous event:''' {{F1 GP|${prev.year}|${prev.name}}} (${prev.dateRangeDesktop})`);
  if (latest) lines.push(`:'''${latestLabel}: {{F1 GP|${latest.year}|${latest.name}}} (${latest.dateRangeDesktop})'''`);
  if (next) lines.push(`:'''Next event: ''' {{F1 GP|${next.year}|${next.name}}} (${next.dateRangeDesktop})`);
  lines.push('</div>');
  return lines.join('\n');
}

function renderMobileEvents(prev: EventInfo | null, latest: EventInfo | null, next: EventInfo | null, latestLabel: string): string {
  const lines = ['<!-- Mobile -->', '<div class="news-events" style="display: none;">'];
  if (prev) lines.push(`:'''Previous event:''' [[${prev.year} ${prev.fullName}|${prev.name} GP]] <small>(${prev.dateRangeMobile})</small>`);
  if (latest) lines.push(`:'''${latestLabel}: [[${latest.year} ${latest.fullName}|${latest.name} GP]] <small>(${latest.dateRangeMobile})</small>'''`);
  if (next) lines.push(`:'''Next event: ''' [[${next.year} ${next.fullName}|${next.name} GP]] <small>(${next.dateRangeMobile})</small>`);
  lines.push('</div>');
  return lines.join('\n');
}

export function generateLatestEventsWikitext(
  prev: EventInfo | null,
  latest: EventInfo | null,
  next: EventInfo | null,
  isOngoing?: boolean
): string {
  const latestLabel = isOngoing ? 'Current event' : 'Latest event';
  return `${renderDesktopEvents(prev, latest, next, latestLabel)}\n\n${renderMobileEvents(prev, latest, next, latestLabel)}`;
}

const CUSTOM_DRIVER_WIKI_NAMES: Record<string, string> = {
  sainz: 'Carlos Sainz, Jr.',
  bottas: 'Valtteri Bottas',
};

const CUSTOM_TEAM_WIKI_NAMES: Record<string, string> = {
  alpine: 'Alpine',
  rb: 'Racing Bulls',
  haas: 'Haas',
  cadillac: 'Cadillac',
};

function getDriverWikiName(driver: any): string {
  return CUSTOM_DRIVER_WIKI_NAMES[driver.driverId] || `${driver.givenName} ${driver.familyName}`;
}

function getTeamWikiName(constructor: any): string {
  return CUSTOM_TEAM_WIKI_NAMES[constructor.constructorId] || constructor.name;
}

export function generateCareerPointsWikitext(standings: DriverStanding[]): string {
  const maxLen = Math.max(...standings.map(s => getDriverWikiName(s.Driver).length));
  const rows = standings.map(s => `|${getDriverWikiName(s.Driver).padEnd(maxLen, ' ')} = ${s.points}`);
  return ['{{#switch:{{{1}}}', ...rows, '|#default = 0', '}}<noinclude>[[Category:Career Results Templates]][[Category:2026 Results Templates]]</noinclude>'].join('\n');
}

export function generateCareerPositionWikitext(standings: DriverStanding[]): string {
  const rows = standings.map((s, idx) => `|${getOrdinal(idx + 1).padEnd(6, ' ')} = ${getDriverWikiName(s.Driver)}`);
  return ['{{#switch:{{{1}}}', ...rows, '|#default = ', '}}<noinclude>[[Category:Career Results Templates]][[Category:2026 Results Templates]]</noinclude>'].join('\n');
}

export function generateCareerTeamPositionWikitext(standings: ConstructorStanding[]): string {
  const rows = standings.map((s, idx) => `|${getOrdinal(idx + 1).padEnd(6, ' ')} = ${getTeamWikiName(s.Constructor)}`);
  return ['{{#switch:{{{1}}}', ...rows, '}}<noinclude>[[Category:2026 Results Templates]]</noinclude>'].join('\n');
}
