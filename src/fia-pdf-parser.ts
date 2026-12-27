import { extractText, getDocumentProxy } from 'unpdf';
import type { Driver } from './f1-api';

export interface FiaDriverRow {
  number: string;
  tla: string;
  name: string;
  natCode: string;
  team: string;
  constructor: string;
  isFp1TestDriver: boolean;
}

const CONSTRUCTOR_SUFFIXES = [
  'McLaren Mercedes',
  'Red Bull Racing Red Bull Ford',
  'Atlassian Williams Mercedes',
  'Racing Bulls Red Bull Ford',
  'Aston Martin Aramco Honda',
  'Alpine Mercedes',
  'Cadillac Ferrari',
  'Haas Ferrari',
  'Mercedes',
  'Ferrari',
  'Audi',
] as const;

function splitTeamAndConstructor(rest: string): { team: string; constructor: string } {
  const trimmed = rest.trim();
  for (const suffix of CONSTRUCTOR_SUFFIXES) {
    if (trimmed.endsWith(suffix)) {
      return {
        team: trimmed.slice(0, -suffix.length).trim(),
        constructor: suffix,
      };
    }
  }
  return { team: trimmed, constructor: '' };
}

const ROW_START_REGEX = /(\d{1,3})\s+([A-Z]{3})\s+/g;

const FP1_SECTION_MARKERS = [
  'may also take part in fp1',
  'may also take part in free practice 1',
  'following drivers may also take part in fp1',
];

const FIA_NAT_TO_FLAG: Record<string, string> = {
  GBR: '{{GBR}}',
  AUS: '{{AUS}}',
  NED: '{{NED}}',
  ITA: '{{ITA}}',
  FRA: '{{FRA}}',
  MON: '{{MCO}}',
  MCO: '{{MCO}}',
  THA: '{{THA}}',
  ESP: '{{ESP}}',
  NZL: '{{NZL}}',
  CAN: '{{CAN}}',
  JPN: '{{JPN}}',
  GER: '{{GER}}',
  BRA: '{{BRA}}',
  ARG: '{{ARG}}',
  MEX: '{{MEX}}',
  FIN: '{{FIN}}',
  USA: '{{USA}}',
  SWE: '{{SWE}}',
  EST: '{{EST}}',
  BEL: '{{BEL}}',
  DEN: '{{DEN}}',
  CHN: '{{CHN}}',
  POL: '{{POL}}',
  RUS: '{{RAF}}',
  RAF: '{{RAF}}',
};

export function getFlagFromNatCode(natCode: string | undefined | null): string {
  if (!natCode) return '{{FIA}}';
  return FIA_NAT_TO_FLAG[natCode.toUpperCase()] || '{{FIA}}';
}

export async function extractPdfText(pdfBuffer: Uint8Array): Promise<string> {
  const pdf = await getDocumentProxy(pdfBuffer);
  const { text } = await extractText(pdf, { mergePages: true });
  return text.replace(/\s+/g, ' ').trim();
}

function normalizeWhitespace(pdfText: string): string {
  return pdfText.replace(/\s+/g, ' ').trim();
}

function findFp1SectionStart(normalized: string): number {
  const lower = normalized.toLowerCase();
  const indices = FP1_SECTION_MARKERS.map((marker) => lower.indexOf(marker)).filter(
    (idx) => idx !== -1,
  );
  return indices.length > 0 ? Math.min(...indices) : -1;
}

interface CarNumberContext {
  rawNumber: string;
  tla: string;
  mainDrivers: Driver[];
  isFp1Section: boolean;
}

function findPermanentNumberByTla(tla: string, mainDrivers: Driver[]): string | undefined {
  const upperTla = tla.toUpperCase();
  const match = mainDrivers.find((d) => d.code?.toUpperCase() === upperTla);
  return match?.permanentNumber;
}

function isValidRaceNumber(segment: string): boolean {
  const parsed = parseInt(segment, 10);
  return parsed >= 1 && parsed <= 99;
}

function normalizeThreeDigitNumber(digits: string): string {
  const firstTwo = digits.slice(0, 2);
  if (isValidRaceNumber(firstTwo)) return firstTwo;
  const lastTwo = digits.slice(1);
  if (isValidRaceNumber(lastTwo)) return lastTwo;
  return digits;
}

function normalizeCarNumber(ctx: CarNumberContext): string {
  const permanent = findPermanentNumberByTla(ctx.tla, ctx.mainDrivers);
  if (permanent) return permanent;

  const digits = ctx.rawNumber.trim();
  if (!digits) return digits;
  if (ctx.isFp1Section && /^[1-6]\d{2}$/.test(digits)) {
    return digits.slice(1);
  }
  if (/^\d{3}$/.test(digits)) {
    return normalizeThreeDigitNumber(digits);
  }
  return digits;
}

function titleCaseName(name: string): string {
  return name
    .split(/\s+/)
    .map((part) => {
      if (!part) return part;
      if (part.length <= 3 && part === part.toUpperCase()) {
        return part.charAt(0) + part.slice(1).toLowerCase();
      }
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    })
    .join(' ');
}

interface RowStart {
  index: number;
  rawNumber: string;
  tla: string;
}

function findRowStarts(text: string): RowStart[] {
  const starts: RowStart[] = [];
  ROW_START_REGEX.lastIndex = 0;
  let startMatch: RegExpExecArray | null;
  while ((startMatch = ROW_START_REGEX.exec(text)) !== null) {
    starts.push({
      index: startMatch.index,
      rawNumber: startMatch[1],
      tla: startMatch[2],
    });
  }
  return starts;
}

function parseSingleRow(
  rowBody: string,
  start: RowStart,
  mainDrivers: Driver[],
  isFp1Section: boolean,
): FiaDriverRow | null {
  if (!rowBody) return null;
  const natMatch = rowBody.match(/^(.+?)\s+([A-Z]{3})\s+(.+)$/);
  if (!natMatch) return null;

  const [, rawName, natCode, teamAndConstructor] = natMatch;
  if (!natCode) return null;
  const { team, constructor } = splitTeamAndConstructor(teamAndConstructor);
  if (!constructor) return null;

  return {
    number: normalizeCarNumber({
      rawNumber: start.rawNumber,
      tla: start.tla,
      mainDrivers,
      isFp1Section,
    }),
    tla: start.tla,
    name: titleCaseName(rawName.trim()),
    natCode: natCode.toUpperCase(),
    team: team.trim(),
    constructor: constructor.trim(),
    isFp1TestDriver: isFp1Section,
  };
}

function parseRowsFromText(
  text: string,
  mainDrivers: Driver[],
  isFp1Section: boolean,
): FiaDriverRow[] {
  const rows: FiaDriverRow[] = [];
  const seen = new Set<string>();
  const starts = findRowStarts(text);

  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const sliceStart = start.index + start.rawNumber.length + 1 + start.tla.length + 1;
    const sliceEnd = i + 1 < starts.length ? starts[i + 1].index : text.length;
    const row = parseSingleRow(
      text.slice(sliceStart, sliceEnd).trim(),
      start,
      mainDrivers,
      isFp1Section,
    );
    if (!row) continue;

    const key = `${row.tla}:${row.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }

  return rows;
}

export function parseFiaEntryListPdf(
  pdfText: string,
  mainDrivers: Driver[] = [],
): {
  entrants: FiaDriverRow[];
  fp1TestDrivers: FiaDriverRow[];
} {
  const normalized = normalizeWhitespace(pdfText);
  const fp1Start = findFp1SectionStart(normalized);

  const mainText = fp1Start === -1 ? normalized : normalized.slice(0, fp1Start);
  const fp1Text = fp1Start === -1 ? '' : normalized.slice(fp1Start);

  const entrants = parseRowsFromText(mainText, mainDrivers, false);
  const fp1TestDrivers = fp1Text ? parseRowsFromText(fp1Text, mainDrivers, true) : [];

  const mainTlas = new Set(entrants.map((r) => r.tla));
  const filteredFp1 = fp1TestDrivers.filter((row) => !mainTlas.has(row.tla));

  return { entrants, fp1TestDrivers: filteredFp1 };
}

export function buildDriverNameLookup(rows: FiaDriverRow[]): Map<string, FiaDriverRow> {
  const lookup = new Map<string, FiaDriverRow>();
  for (const row of rows) {
    const keys = [
      row.name.toLowerCase(),
      row.name.toLowerCase().replace(/[\s'-]/g, ''),
      row.tla.toLowerCase(),
    ];
    for (const key of keys) {
      lookup.set(key, row);
    }
  }
  return lookup;
}

function rowMatchesCleanName(row: FiaDriverRow, cleanName: string, lastName: string): boolean {
  const rowLower = row.name.toLowerCase();
  if (rowLower === cleanName) return true;
  const hasLastName = lastName.length > 2 && rowLower.includes(lastName);
  return hasLastName && (cleanName.includes(rowLower) || rowLower.includes(cleanName));
}

export function isDriverListedInFiaPdf(
  driverName: string,
  pdfText: string,
  mainDrivers: Driver[] = [],
): boolean {
  const { entrants, fp1TestDrivers } = parseFiaEntryListPdf(pdfText, mainDrivers);
  const allRows = [...entrants, ...fp1TestDrivers];
  const lookup = buildDriverNameLookup(allRows);
  const cleanName = driverName
    .toLowerCase()
    .replace(/[\s'-]/g, ' ')
    .trim();
  const cleanKey = cleanName.replace(/\s+/g, '');

  if (lookup.has(cleanName) || lookup.has(cleanKey)) {
    return true;
  }

  const parts = cleanName.split(/\s+/);
  const lastName = parts[parts.length - 1];
  return allRows.some((row) => rowMatchesCleanName(row, cleanName, lastName));
}
