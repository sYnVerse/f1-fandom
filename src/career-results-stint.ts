/**
 * Stint-aware Career Results GP templates and Points/2026 splits.
 */

import { RaceResult, DriverStanding } from './f1-api';
import { driverIdToWikiName, normalizeName } from './stats';
import { DRIVER_TO_CONSTRUCTOR_2026 } from './season-roster-2026';
import {
  TeamDriversRegistry,
  getStintWikiName,
  driverHasNumberedStints,
} from './team-drivers-registry';

export const CAREER_RESULTS_MANUAL_MARKER = '<!-- manual -->';

const WIKI_DRIVER_LIST = [
  'Max Verstappen',
  'Isack Hadjar',
  'Charles Leclerc',
  'Lewis Hamilton',
  'George Russell',
  'Andrea Kimi Antonelli',
  'Pierre Gasly',
  'Franco Colapinto',
  'Lando Norris',
  'Oscar Piastri',
  'Carlos Sainz, Jr.',
  'Alexander Albon',
  'Liam Lawson',
  'Arvid Lindblad',
  'Lance Stroll',
  'Fernando Alonso',
  'Nico Hülkenberg',
  'Gabriel Bortoleto',
  'Esteban Ocon',
  'Oliver Bearman',
  'Valtteri Bottas',
  'Sergio Pérez',
];

const PAD_WIDTH = 22;

export interface CareerResultsRow {
  switchKey: string;
  value: string;
  isManual: boolean;
}

function getOrdinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

const SPECIAL_RESULT_TEMPLATES: Record<string, string> = {
  R: '{{Ret}}',
  D: '{{DSQ}}',
  W: '{{DNS}}',
};

function formatClassifiedPosition(r: RaceResult, isSprint: boolean): string {
  const posVal = parseInt(r.position, 10);
  const ord = getOrdinal(posVal);
  const isFL = r.FastestLap?.rank === '1';
  // Sprint awards points to P1–P8 only; GP awards points to P1–P10.
  const pointsCutoff = isSprint ? 8 : 10;
  const label = isFL ? `${ord}|fl` : ord;
  return posVal <= pointsCutoff ? `{{${label}}}` : label;
}

export function formatRaceResultValue(r: RaceResult, options?: { isSprint?: boolean }): string {
  const posText = r.positionText || r.position;
  const base =
    SPECIAL_RESULT_TEMPLATES[posText] ?? formatClassifiedPosition(r, Boolean(options?.isSprint));
  return r.grid === '1' ? `${base}{{Pole}}` : base;
}

function wikiNameToDriverId(wikiName: string): string | null {
  const trimmed = wikiName.trim();
  for (const [id, name] of Object.entries(driverIdToWikiName)) {
    if (name === trimmed || normalizeName(name) === normalizeName(trimmed)) {
      return id;
    }
  }
  return null;
}

function getRaceDriverId(r: RaceResult): string | null {
  const d = r.driver ?? (r as any).Driver;
  return d?.driverId ?? null;
}

function getRaceConstructorId(r: RaceResult): string | null {
  const c = r.constructor ?? (r as any).Constructor;
  return c?.constructorId ?? null;
}

/** Build `#switch` key: plain name or `|Canonical|Stint` pipe alias. */
export function buildStintSwitchKey(
  registry: TeamDriversRegistry | null,
  driverId: string,
  racedConstructorId: string,
): string {
  const canonical = driverIdToWikiName[driverId];
  if (!canonical) return '';

  if (!registry) return canonical;

  const stintName = getStintWikiName(registry, driverId, racedConstructorId);
  if (!stintName) {
    return canonical;
  }
  if (stintName === canonical) {
    return canonical;
  }
  if (driverHasNumberedStints(registry, driverId)) {
    return `${canonical}|${stintName}`;
  }
  return canonical;
}

function parseSwitchKeyNames(switchKey: string): string[] {
  return switchKey
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
}

function switchKeysOverlap(a: string, b: string): boolean {
  const setA = new Set(parseSwitchKeyNames(a).map((n) => normalizeName(n)));
  for (const name of parseSwitchKeyNames(b)) {
    if (setA.has(normalizeName(name))) return true;
  }
  return false;
}

function stripManualMarker(value: string): { value: string; isManual: boolean } {
  const isManual = value.includes(CAREER_RESULTS_MANUAL_MARKER);
  const cleaned = value.replace(CAREER_RESULTS_MANUAL_MARKER, '').trim();
  return { value: cleaned, isManual };
}

/** Parse driver rows from a Career Results `#switch` template. */
export function parseCareerResultsSwitchRows(wikitext: string): Map<string, CareerResultsRow> {
  const rows = new Map<string, CareerResultsRow>();
  if (!wikitext) return rows;

  for (const line of wikitext.split('\n')) {
    const match = line.match(/^\|([^=]+)=\s*(.*)$/);
    if (!match) continue;
    const switchKey = match[1].trim();
    if (switchKey === '#default') continue;

    const rawValue = match[2];
    const { value, isManual } = stripManualMarker(rawValue);
    rows.set(switchKey, { switchKey, value, isManual });
  }
  return rows;
}

function serializeCareerResultsRows(
  rows: Map<string, CareerResultsRow>,
  categoryLine: string,
): string {
  const keys = Array.from(rows.keys());
  const maxKeyLen = Math.max(...keys.map((k) => k.length), PAD_WIDTH);

  let wikitext = '{{#switch:{{{1}}}\n';
  for (const key of keys) {
    const row = rows.get(key)!;
    const paddedKey = key.padEnd(maxKeyLen, ' ');
    const suffix = row.isManual ? ` ${CAREER_RESULTS_MANUAL_MARKER}` : '';
    wikitext += `|${paddedKey} = ${row.value}${suffix}\n`;
  }
  wikitext += '|#default = \n';
  wikitext += categoryLine;
  return wikitext;
}

function extractCategorySuffix(wikitext: string): string {
  const idx = wikitext.indexOf('}}<noinclude>');
  if (idx === -1) {
    return '}}<noinclude>[[Category:2026 Results Templates]]</noinclude>';
  }
  return wikitext.slice(idx);
}

function removeSupersededCanonicalRows(merged: Map<string, CareerResultsRow>): void {
  for (const key of Array.from(merged.keys())) {
    if (key.includes('|')) continue;
    const canonical = key.trim();
    const superseded = Array.from(merged.keys()).some((other) => {
      if (!other.includes('|')) return false;
      const parts = parseSwitchKeyNames(other);
      return parts.length > 0 && normalizeName(parts[0]) === normalizeName(canonical);
    });
    if (superseded) {
      merged.delete(key);
    }
  }
}

function findExistingRowByKeyOrOverlap(
  existing: Map<string, CareerResultsRow>,
  key: string,
): CareerResultsRow | undefined {
  const exact = existing.get(key);
  if (exact) return exact;
  for (const [exKey, exRow] of existing) {
    if (switchKeysOverlap(exKey, key)) return exRow;
  }
  return undefined;
}

function chooseMergedRow(
  key: string,
  genRow: CareerResultsRow,
  existingRow: CareerResultsRow | undefined,
): CareerResultsRow {
  if (existingRow?.isManual) {
    return { ...existingRow, switchKey: key };
  }
  if (!genRow.value.trim() && existingRow?.value.trim()) {
    return {
      switchKey: key,
      value: existingRow.value,
      isManual: existingRow.isManual,
    };
  }
  return { ...genRow };
}

function preserveUnmatchedManualRows(
  existing: Map<string, CareerResultsRow>,
  merged: Map<string, CareerResultsRow>,
): void {
  for (const [exKey, exRow] of existing) {
    if (!exRow.isManual) continue;
    const already = Array.from(merged.keys()).some((k) => switchKeysOverlap(k, exKey));
    if (!already) merged.set(exKey, exRow);
  }
}

function isPlainRowMatchingAlias(
  existing: Map<string, CareerResultsRow>,
  genKey: string,
  genRow: CareerResultsRow,
): boolean {
  if (!genKey.includes('|') || !genRow.value.trim()) return false;
  const canonical = parseSwitchKeyNames(genKey)[0];
  if (!canonical) return false;
  const plainRow = existing.get(canonical);
  return Boolean(plainRow && !plainRow.isManual && plainRow.value.trim() === genRow.value.trim());
}

/** True when wiki still has a plain driver row that should be a pipe-alias stint key. */
export function gpTemplateNeedsStintAliasUpgrade(
  existingWikitext: string,
  generatedWikitext: string,
): boolean {
  const existing = parseCareerResultsSwitchRows(existingWikitext);
  const generated = parseCareerResultsSwitchRows(generatedWikitext);
  for (const [genKey, genRow] of generated) {
    if (isPlainRowMatchingAlias(existing, genKey, genRow)) return true;
  }
  return false;
}

/** Sprint templates incorrectly using {{9th}}/{{10th}} when only P1–P8 score. */
export function sprintTemplateNeedsPositionFormatFix(wikitext: string): boolean {
  return /\{\{9th(?:\|fl)?\}\}/.test(wikitext) || /\{\{10th(?:\|fl)?\}\}/.test(wikitext);
}

export function mergeCareerResultsGpTemplate(
  existingWikitext: string,
  generatedWikitext: string,
): { wikitext: string; changed: boolean } {
  const existing = parseCareerResultsSwitchRows(existingWikitext);
  const generated = parseCareerResultsSwitchRows(generatedWikitext);
  const categoryLine = extractCategorySuffix(generatedWikitext || existingWikitext);

  const merged = new Map<string, CareerResultsRow>();
  for (const [key, genRow] of generated) {
    const existingRow = findExistingRowByKeyOrOverlap(existing, key);
    merged.set(key, chooseMergedRow(key, genRow, existingRow));
  }
  preserveUnmatchedManualRows(existing, merged);
  removeSupersededCanonicalRows(merged);

  const result = serializeCareerResultsRows(merged, categoryLine);
  return { wikitext: result, changed: result.trim() !== (existingWikitext || '').trim() };
}

interface ResultRowBuildContext {
  rowMap: Map<string, CareerResultsRow>;
  driversWithStintRows: Set<string>;
  raceDriverNames: Set<string>;
  registry: TeamDriversRegistry | null;
  isSprint: boolean;
}

function resolveRosterSwitchKey(
  wikiName: string,
  driverId: string | null,
  registry: TeamDriversRegistry | null,
): string {
  if (!driverId || !registry) return wikiName;
  const rosterConstructor = DRIVER_TO_CONSTRUCTOR_2026[driverId];
  if (!rosterConstructor) return wikiName;
  return buildStintSwitchKey(registry, driverId, rosterConstructor) || wikiName;
}

function addResultRows(ctx: ResultRowBuildContext, results: RaceResult[]): void {
  for (const r of results) {
    const driverId = getRaceDriverId(r);
    const constructorId = getRaceConstructorId(r);
    if (!driverId || !constructorId) continue;

    const switchKey = buildStintSwitchKey(ctx.registry, driverId, constructorId);
    if (!switchKey) continue;

    ctx.rowMap.set(switchKey, {
      switchKey,
      value: formatRaceResultValue(r, { isSprint: ctx.isSprint }),
      isManual: false,
    });
    ctx.driversWithStintRows.add(driverId);
  }
}

function addBlankRosterRows(ctx: ResultRowBuildContext): void {
  for (const wikiName of WIKI_DRIVER_LIST) {
    const driverId = wikiNameToDriverId(wikiName);
    if (driverId && ctx.driversWithStintRows.has(driverId)) continue;
    const switchKey = resolveRosterSwitchKey(wikiName, driverId, ctx.registry);
    if (!ctx.rowMap.has(switchKey)) {
      ctx.rowMap.set(switchKey, { switchKey, value: '', isManual: false });
    }
  }
}

function shouldAddFillInResult(
  canonical: string | undefined,
  raceDriverNames: Set<string>,
): canonical is string {
  return Boolean(canonical && !raceDriverNames.has(normalizeName(canonical)));
}

function addFillInResultRows(ctx: ResultRowBuildContext, results: RaceResult[]): void {
  for (const r of results) {
    const driverId = getRaceDriverId(r);
    const constructorId = getRaceConstructorId(r);
    if (!driverId || !constructorId) continue;

    const canonical = driverIdToWikiName[driverId];
    if (!shouldAddFillInResult(canonical, ctx.raceDriverNames)) continue;

    const switchKey = buildStintSwitchKey(ctx.registry, driverId, constructorId) || canonical;
    if (!ctx.rowMap.has(switchKey)) {
      ctx.rowMap.set(switchKey, {
        switchKey,
        value: formatRaceResultValue(r, { isSprint: ctx.isSprint }),
        isManual: false,
      });
    }
  }
}

function isUniqueTestDriverName(
  trimmed: string,
  raceDriverNames: Set<string>,
  seen: Set<string>,
): boolean {
  if (!trimmed) return false;
  if (raceDriverNames.has(normalizeName(trimmed))) return false;
  return !seen.has(trimmed.toLowerCase());
}

function addTestDriverRows(ctx: ResultRowBuildContext, testDriverNames: string[]): void {
  const seen = new Set<string>();
  for (const name of testDriverNames) {
    const trimmed = name.trim();
    if (!isUniqueTestDriverName(trimmed, ctx.raceDriverNames, seen)) continue;
    seen.add(trimmed.toLowerCase());
    ctx.rowMap.set(trimmed, { switchKey: trimmed, value: '{{TD}}', isManual: false });
  }
}

function findStintRowKeysForDriver(
  rowMap: Map<string, CareerResultsRow>,
  wikiName: string,
): string[] {
  const target = normalizeName(wikiName);
  return Array.from(rowMap.keys()).filter(
    (key) => key.includes('|') && key.split('|').some((p) => normalizeName(p) === target),
  );
}

function addOrderedDriverKeys(
  ctx: ResultRowBuildContext,
  wikiName: string,
  addKey: (key: string) => void,
): void {
  const driverId = wikiNameToDriverId(wikiName);
  if (driverId && ctx.driversWithStintRows.has(driverId)) {
    for (const key of findStintRowKeysForDriver(ctx.rowMap, wikiName)) addKey(key);
    return;
  }
  const switchKey = resolveRosterSwitchKey(wikiName, driverId, ctx.registry);
  addKey(ctx.rowMap.has(switchKey) ? switchKey : wikiName);
}

function orderCareerResultsRows(ctx: ResultRowBuildContext): Map<string, CareerResultsRow> {
  const ordered = new Map<string, CareerResultsRow>();
  const addKey = (key: string) => {
    const row = ctx.rowMap.get(key);
    if (row && !ordered.has(key)) ordered.set(key, row);
  };

  for (const wikiName of WIKI_DRIVER_LIST) {
    addOrderedDriverKeys(ctx, wikiName, addKey);
  }
  for (const key of ctx.rowMap.keys()) addKey(key);
  return ordered;
}

export function generateStintAwareWikiResultsText(
  results: RaceResult[],
  registry: TeamDriversRegistry | null,
  testDriverNames: string[] = [],
  isSprint = false,
): string {
  const ctx: ResultRowBuildContext = {
    rowMap: new Map<string, CareerResultsRow>(),
    driversWithStintRows: new Set<string>(),
    raceDriverNames: new Set(WIKI_DRIVER_LIST.map((n) => normalizeName(n))),
    registry,
    isSprint,
  };

  addResultRows(ctx, results);
  addBlankRosterRows(ctx);
  addFillInResultRows(ctx, results);
  addTestDriverRows(ctx, testDriverNames);

  const orderedRows = orderCareerResultsRows(ctx);
  return serializeCareerResultsRows(
    orderedRows,
    '}}<noinclude>[[Category:2026 Results Templates]]</noinclude>',
  );
}

/** Sum race points per (driverId, constructorId) across completed rounds. */
export function computeStintPointsFromRaces(
  raceResults: RaceResult[],
  registry: TeamDriversRegistry,
): Map<string, number> {
  const sums = new Map<string, number>();

  for (const r of raceResults) {
    const driverId = getRaceDriverId(r);
    const constructorId = getRaceConstructorId(r);
    if (!driverId || !constructorId) continue;

    const stintName = getStintWikiName(registry, driverId, constructorId);
    if (!stintName) continue;

    const pts = parseFloat(r.points) || 0;
    sums.set(stintName, (sums.get(stintName) ?? 0) + pts);
  }

  return sums;
}

export interface StintPointsExtras {
  /** stint wiki name → points string */
  stintRows: Record<string, string>;
}

interface StintPointsAccumulator {
  registry: TeamDriversRegistry;
  standingPoints: Map<string, number>;
  stintSums: Map<string, number>;
  stintRows: Record<string, string>;
}

function assignDriverStintPoints(driverId: string, acc: StintPointsAccumulator): void {
  const entries = acc.registry.stintsByDriverId.get(driverId) ?? [];
  const numbered = entries.filter((e) => e.stintWikiName !== e.canonicalWikiName);
  if (numbered.length === 0) return;

  const rosterConstructor = DRIVER_TO_CONSTRUCTOR_2026[driverId];
  const canonicalTotal = acc.standingPoints.get(driverId) ?? 0;
  let crossTeamTotal = 0;

  for (const entry of numbered) {
    if (rosterConstructor && entry.constructorId === rosterConstructor) continue;
    const pts = acc.stintSums.get(entry.stintWikiName) ?? 0;
    acc.stintRows[entry.stintWikiName] = formatPointsValue(pts);
    crossTeamTotal += pts;
  }

  const homeEntry = numbered.find(
    (e) => rosterConstructor && e.constructorId === rosterConstructor,
  );
  if (homeEntry) {
    acc.stintRows[homeEntry.stintWikiName] = formatPointsValue(
      Math.max(0, canonicalTotal - crossTeamTotal),
    );
  }
}

/** Build extra Points/2026 rows for numbered stint keys from Team Drivers. */
export function buildStintPointsExtras(
  standings: DriverStanding[],
  registry: TeamDriversRegistry,
  raceResults: RaceResult[],
): StintPointsExtras {
  const acc: StintPointsAccumulator = {
    registry,
    standingPoints: new Map(standings.map((s) => [s.Driver.driverId, parseFloat(s.points) || 0])),
    stintSums: computeStintPointsFromRaces(raceResults, registry),
    stintRows: {},
  };

  const driversWithStints = new Set(
    registry.stints
      .filter((s) => s.driverId && s.stintWikiName !== s.canonicalWikiName)
      .map((s) => s.driverId as string),
  );
  for (const driverId of driversWithStints) {
    assignDriverStintPoints(driverId, acc);
  }

  // Include zero-point stint slots referenced in Team Drivers (e.g. Tsunoda).
  for (const entry of registry.stints) {
    if (
      entry.stintWikiName !== entry.canonicalWikiName &&
      !(entry.stintWikiName in acc.stintRows)
    ) {
      acc.stintRows[entry.stintWikiName] = '0';
    }
  }

  return { stintRows: acc.stintRows };
}

function formatPointsValue(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(n);
}

function getDriverWikiName(driver: {
  driverId: string;
  givenName: string;
  familyName: string;
}): string {
  const customMap: Record<string, string> = {
    sainz: 'Carlos Sainz, Jr.',
    bottas: 'Valtteri Bottas',
  };
  if (customMap[driver.driverId]) {
    return customMap[driver.driverId];
  }
  return `${driver.givenName} ${driver.familyName}`;
}

function sortPointsKeys(keys: string[], standingsOrder: string[]): string[] {
  const orderIndex = new Map(standingsOrder.map((name, idx) => [name, idx]));
  return keys.sort((a, b) => {
    const aIdx = orderIndex.get(a) ?? 1000;
    const bIdx = orderIndex.get(b) ?? 1000;
    return aIdx !== bIdx ? aIdx - bIdx : a.localeCompare(b);
  });
}

function serializePointsRows(
  merged: Map<string, CareerResultsRow>,
  keys: string[],
  categoryLine: string,
): string {
  const maxLen = Math.max(...keys.map((k) => k.length), 1);
  let wikitext = '{{#switch:{{{1}}}\n';
  for (const key of keys) {
    const row = merged.get(key)!;
    const suffix = row.isManual ? ` ${CAREER_RESULTS_MANUAL_MARKER}` : '';
    wikitext += `|${key.padEnd(maxLen, ' ')} = ${row.value}${suffix}\n`;
  }
  return `${wikitext}|#default = 0\n${categoryLine}`;
}

function resolvePointsCategoryLine(existingWikitext: string): string {
  if (existingWikitext.includes('Career Results Templates')) {
    return existingWikitext.slice(existingWikitext.indexOf('}}<noinclude>'));
  }
  return '}}<noinclude>[[Category:Career Results Templates]][[Category:2026 Results Templates]]</noinclude>';
}

function mergeGeneratedPointsRows(
  existing: Map<string, CareerResultsRow>,
  generatedRows: Map<string, string>,
): Map<string, CareerResultsRow> {
  const merged = new Map<string, CareerResultsRow>();
  for (const [key, value] of generatedRows) {
    const ex = existing.get(key);
    merged.set(key, ex?.isManual ? ex : { switchKey: key, value, isManual: false });
  }
  for (const [key, row] of existing) {
    if (row.isManual || (!merged.has(key) && isExtraPointsKey(key))) {
      merged.set(key, row);
    }
  }
  return merged;
}

/** Merge generated Points wikitext with existing, preserving manual rows and extras. */
export function mergeCareerPointsWikitext(
  existingWikitext: string,
  generatedRows: Map<string, string>,
  standingsOrder: string[] = [],
): { wikitext: string; changed: boolean } {
  const existing = parseCareerResultsSwitchRows(existingWikitext);
  const merged = mergeGeneratedPointsRows(existing, generatedRows);
  const keys = sortPointsKeys(Array.from(merged.keys()), standingsOrder);
  const wikitext = serializePointsRows(merged, keys, resolvePointsCategoryLine(existingWikitext));
  return { wikitext, changed: wikitext.trim() !== (existingWikitext || '').trim() };
}

function isExtraPointsKey(key: string): boolean {
  return /\boffset\s*$/i.test(key) || /\bdeduction\s*$/i.test(key);
}

/** Build canonical driver points rows plus stint split rows. */
export function buildCareerPointsRows(
  standings: DriverStanding[],
  registry: TeamDriversRegistry | null,
  raceResults: RaceResult[],
): Map<string, string> {
  const rows = new Map<string, string>();

  for (const s of standings) {
    const wikiName = getDriverWikiName(s.Driver);
    rows.set(wikiName, s.points);
  }

  if (registry) {
    const extras = buildStintPointsExtras(standings, registry, raceResults);
    for (const [stintName, pts] of Object.entries(extras.stintRows)) {
      rows.set(stintName, pts);
    }
  }

  return rows;
}
