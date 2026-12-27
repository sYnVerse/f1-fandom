import {
  getRaceResult,
  getQualifyingResult,
  getSchedule,
  getLapChart,
  RaceResult,
  F1ApiContext,
  ScheduleRace,
} from './f1-api';
import { parsePipeParamLine } from './wikitext-parse';
import { trackedKvPut } from './kv-ops';

export const CIRCUIT_LENGTHS: Record<string, number> = {
  albert_park: 5.278,
  shanghai: 5.451,
  suzuka: 5.807,
  bahrain: 5.412,
  jeddah: 6.174,
  miami: 5.412,
  emilia_romagna: 4.909,
  monaco: 3.337,
  catalunya: 4.657,
  villeneuve: 4.361,
  red_bull_ring: 4.318,
  silverstone: 5.891,
  hungaroring: 4.381,
  spa: 7.004,
  zandvoort: 4.259,
  monza: 5.793,
  baku: 6.003,
  marina_bay: 4.94,
  cota: 5.513,
  rodriguez: 4.304,
  interlagos: 4.309,
  vegas: 6.201,
  losail: 5.419,
  yas_marina: 5.281,
};

export const BASE_STATS_2025: Record<string, Record<string, string>> = {
  Championships: {
    'Lewis Hamilton': '7',
    'Max Verstappen': '4',
    'Fernando Alonso': '2',
    'Lando Norris': '1',
  },
  Distance: {
    'Fernando Alonso': '113668',
    'Lewis Hamilton': '107064',
    'Nico Hülkenberg': '65279',
    'Max Verstappen': '61842',
    'Carlos Sainz, Jr.': '59959',
    'Lance Stroll': '50331',
    'Esteban Ocon': '46862',
    'Pierre Gasly': '46235',
    'Charles Leclerc': '45434',
    'Lando Norris': '41945',
    'George Russell': '40973',
    'Alexander Albon': '33031',
    'Oscar Piastri': '18042',
    'Liam Lawson': '1514',
    'Oliver Bearman': '309',
    'Franco Colapinto': '5087',
    'Andrea Kimi Antonelli': '4521',
    'Gabriel Bortoleto': '4638',
    'Isack Hadjar': '4633',
    'Sergio Pérez': '78600',
    'Valtteri Bottas': '69983',
  },
  DistanceLed: {
    'Lewis Hamilton': '27975',
    'Max Verstappen': '18187',
    'Fernando Alonso': '8673',
    'Charles Leclerc': '4493',
    'Lando Norris': '2804',
    'Oscar Piastri': '2723',
    'George Russell': '1611',
    'Carlos Sainz, Jr.': '1533',
    'Esteban Ocon': '351',
    'Nico Hülkenberg': '194',
    'Lance Stroll': '171',
    'Pierre Gasly': '151',
    'Andrea Kimi Antonelli': '62',
    'Alexander Albon': '11',
    'Valtteri Bottas': '3826',
    'Sergio Pérez': '2023',
  },
  Doubles: {
    'Lewis Hamilton': '61',
    'Max Verstappen': '32',
    'Fernando Alonso': '14',
    'Valtteri Bottas': '6',
    'Charles Leclerc': '5',
    'Carlos Sainz, Jr.': '3',
    'Lando Norris': '2',
    'Sergio Pérez': '1',
    'Pierre Gasly': '0',
    'Esteban Ocon': '0',
    'Lance Stroll': '0',
    'Oscar Piastri': '0',
    'George Russell': '1',
    'Alexander Albon': '0',
    'Nico Hülkenberg': '0',
  },
  Entries: {
    'Fernando Alonso': '428',
    'Lewis Hamilton': '380',
    'Nico Hülkenberg': '254',
    'Max Verstappen': '233',
    'Carlos Sainz, Jr.': '233',
    'Lance Stroll': '193',
    'Pierre Gasly': '178',
    'Esteban Ocon': '180',
    'Charles Leclerc': '173',
    'Lando Norris': '152',
    'George Russell': '152',
    'Alexander Albon': '129',
    'Oscar Piastri': '70',
    'Liam Lawson': '35',
    'Oliver Bearman': '27',
    'Andrea Kimi Antonelli': '24',
    'Isack Hadjar': '24',
    'Gabriel Bortoleto': '24',
    'Sergio Pérez': '282',
    'Valtteri Bottas': '246',
    'Franco Colapinto': '9',
  },
  FastestLaps: {
    'Lewis Hamilton': '68',
    'Max Verstappen': '36',
    'Fernando Alonso': '26',
    'Lando Norris': '18',
    'George Russell': '11',
    'Charles Leclerc': '11',
    'Oscar Piastri': '9',
    'Carlos Sainz, Jr.': '4',
    'Pierre Gasly': '3',
    'Andrea Kimi Antonelli': '3',
    'Nico Hülkenberg': '2',
    'Esteban Ocon': '1',
    'Alexander Albon': '1',
    'Valtteri Bottas': '19',
    'Sergio Pérez': '12',
  },
  FrontRows: {
    'Lewis Hamilton': '176',
    'Max Verstappen': '85',
    'Charles Leclerc': '43',
    'Fernando Alonso': '42',
    'Lando Norris': '30',
    'George Russell': '17',
    'Oscar Piastri': '17',
    'Carlos Sainz, Jr.': '15',
    'Nico Hülkenberg': '2',
    'Lance Stroll': '2',
    'Pierre Gasly': '1',
    'Andrea Kimi Antonelli': '1',
    'Valtteri Bottas': '46',
    'Sergio Pérez': '13',
  },
  'Grand Chelems': {
    'Valtteri Bottas': '0',
    'Pierre Gasly': '0',
    'Fernando Alonso': '1',
    'Esteban Ocon': '0',
    'Oscar Piastri': '1',
    'Lance Stroll': '0',
    'Charles Leclerc': '1',
    'Carlos Sainz, Jr.': '0',
    'Lando Norris': '0',
    'Lewis Hamilton': '6',
    'George Russell': '0',
    'Max Verstappen': '6',
    'Sergio Pérez': '0',
    'Alexander Albon': '0',
    'Nico Hülkenberg': '0',
  },
  HatTricks: {
    'Lewis Hamilton': '19',
    'Max Verstappen': '14',
    'Fernando Alonso': '5',
    'Lando Norris': '3',
    'Oscar Piastri': '3',
    'Charles Leclerc': '2',
    'George Russell': '1',
    'Valtteri Bottas': '2',
  },
  Laps: {
    'Fernando Alonso': '22696',
    'Lewis Hamilton': '21263',
    'Nico Hülkenberg': '12836',
    'Max Verstappen': '12267',
    'Carlos Sainz, Jr.': '11995',
    'Lance Stroll': '9980',
    'Esteban Ocon': '9259',
    'Pierre Gasly': '9197',
    'Charles Leclerc': '8929',
    'Lando Norris': '8310',
    'George Russell': '8165',
    'Alexander Albon': '6525',
    'Oscar Piastri': '3597',
    'Liam Lawson': '293',
    'Oliver Bearman': '50',
    'Franco Colapinto': '1027',
    'Gabriel Bortoleto': '925',
    'Isack Hadjar': '922',
    'Andrea Kimi Antonelli': '884',
    'Sergio Pérez': '15489',
    'Valtteri Bottas': '13859',
  },
  LapsLed: {
    'Lewis Hamilton': '5488',
    'Max Verstappen': '3699',
    'Fernando Alonso': '1773',
    'Charles Leclerc': '878',
    'Lando Norris': '573',
    'Oscar Piastri': '516',
    'George Russell': '345',
    'Carlos Sainz, Jr.': '300',
    'Esteban Ocon': '80',
    'Nico Hülkenberg': '43',
    'Lance Stroll': '32',
    'Pierre Gasly': '26',
    'Andrea Kimi Antonelli': '11',
    'Alexander Albon': '2',
    'Valtteri Bottas': '728',
    'Sergio Pérez': '389',
  },
  Podiums: {
    'Lewis Hamilton': '202',
    'Max Verstappen': '127',
    'Fernando Alonso': '106',
    'Charles Leclerc': '50',
    'Lando Norris': '44',
    'Carlos Sainz, Jr.': '29',
    'Oscar Piastri': '26',
    'George Russell': '24',
    'Pierre Gasly': '5',
    'Esteban Ocon': '4',
    'Lance Stroll': '3',
    'Andrea Kimi Antonelli': '3',
    'Alexander Albon': '2',
    'Nico Hülkenberg': '1',
    'Isack Hadjar': '1',
    'Valtteri Bottas': '67',
    'Sergio Pérez': '39',
  },
  Points: {
    'Pierre Gasly':
      '{{#expr: 394 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Fernando Alonso':
      '{{#expr: 2267 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Esteban Ocon':
      '{{#expr: 422 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Lance Stroll':
      '{{#expr: 268 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Charles Leclerc':
      '{{#expr: 1074 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Carlos Sainz, Jr.':
      '{{#expr: 982.5 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Lando Norris':
      '{{#expr: 633 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Lewis Hamilton':
      '{{#expr: 4639.5 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'George Russell':
      '{{#expr: 469 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Max Verstappen':
      '{{#expr: 2586.5 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Alexander Albon':
      '{{#expr: 228 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Nico Hülkenberg':
      '{{#expr: 530 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Oscar Piastri':
      '{{#expr: 97 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Oliver Bearman':
      '{{#expr:{{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Liam Lawson':
      '{{#expr: 2 + {{Career Results/Points/2024|{{{1}}}}} + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Franco Colapinto': '{{#expr: 5 + {{Career Results/Points/2025|{{{1}}}}}}}',
    'Andrea Kimi Antonelli': '{{Career Results/Points/2025|{{{1}}}}}',
    'Isack Hadjar': '{{Career Results/Points/2025|{{{1}}}}}',
    'Gabriel Bortoleto': '{{Career Results/Points/2025|{{{1}}}}}',
    'Valtteri Bottas': '1797',
    'Sergio Pérez': '1638',
  },
  Poles: {
    'Lewis Hamilton': '104',
    'Max Verstappen': '48',
    'Charles Leclerc': '27',
    'Fernando Alonso': '22',
    'Lando Norris': '16',
    'George Russell': '7',
    'Carlos Sainz, Jr.': '6',
    'Oscar Piastri': '6',
    'Lance Stroll': '1',
    'Valtteri Bottas': '20',
    'Sergio Pérez': '3',
    'Nico Hülkenberg': '1',
  },
  RacesLed: {
    'Lewis Hamilton': '192',
    'Max Verstappen': '103',
    'Fernando Alonso': '87',
    'Charles Leclerc': '44',
    'Lando Norris': '28',
    'Carlos Sainz, Jr.': '21',
    'Oscar Piastri': '21',
    'George Russell': '15',
    'Nico Hülkenberg': '3',
    'Esteban Ocon': '3',
    'Alexander Albon': '2',
    'Andrea Kimi Antonelli': '2',
    'Pierre Gasly': '1',
    'Lance Stroll': '1',
    'Valtteri Bottas': '38',
    'Sergio Pérez': '28',
  },
  SprintFastestLaps: {
    'Max Verstappen': '9',
    'Sergio Pérez': '3',
    'Lewis Hamilton': '3',
    'Lando Norris': '3',
    'George Russell': '2',
    'Charles Leclerc': '2',
    'Nico Hülkenberg': '1',
    'Pierre Gasly': '1',
  },
  SprintPodiums: {
    'Max Verstappen': '18',
    'Lando Norris': '8',
    'Oscar Piastri': '8',
    'Sergio Pérez': '6',
    'Charles Leclerc': '6',
    'Lewis Hamilton': '6',
    'Carlos Sainz, Jr.': '6',
    'Valtteri Bottas': '3',
    'George Russell': '3',
    'Pierre Gasly': '1',
  },
  SprintPoles: {
    'Max Verstappen': '10',
    'Lando Norris': '3',
    'Oscar Piastri': '3',
    'Lewis Hamilton': '2',
    'Valtteri Bottas': '1',
    'Charles Leclerc': '1',
    'Andrea Kimi Antonelli': '1',
  },
  SprintWins: {
    'Max Verstappen': '13',
    'Valtteri Bottas': '2',
    'Oscar Piastri': '2',
    'Lando Norris': '2',
    'George Russell': '1',
    'Sergio Pérez': '1',
    'Lewis Hamilton': '1',
  },
  Starts: {
    'Fernando Alonso': '425',
    'Lewis Hamilton': '380',
    'Nico Hülkenberg': '250',
    'Max Verstappen': '233',
    'Carlos Sainz, Jr.': '229',
    'Lance Stroll': '189',
    'Esteban Ocon': '180',
    'Pierre Gasly': '177',
    'Charles Leclerc': '171',
    'Lando Norris': '152',
    'George Russell': '152',
    'Alexander Albon': '128',
    'Oscar Piastri': '70',
    'Liam Lawson': '35',
    'Oliver Bearman': '27',
    'Franco Colapinto': '26',
    'Gabriel Bortoleto': '24',
    'Andrea Kimi Antonelli': '24',
    'Isack Hadjar': '23',
    'Sergio Pérez': '281',
    'Valtteri Bottas': '246',
  },
  Wins: {
    'Lewis Hamilton': '105',
    'Max Verstappen': '71',
    'Fernando Alonso': '32',
    'Lando Norris': '11',
    'Oscar Piastri': '9',
    'Charles Leclerc': '8',
    'George Russell': '5',
    'Carlos Sainz, Jr.': '4',
    'Pierre Gasly': '1',
    'Esteban Ocon': '1',
    'Valtteri Bottas': '10',
    'Sergio Pérez': '6',
  },
};

export interface DriverStats {
  Championships: number;
  Distance: number;
  DistanceLed: number;
  Doubles: number;
  Entries: number;
  FastestLaps: number;
  FrontRows: number;
  'Grand Chelems': number;
  HatTricks: number;
  Laps: number;
  LapsLed: number;
  Podiums: number;
  Points: number;
  Poles: number;
  RacesLed: number;
  SprintFastestLaps: number;
  SprintPodiums: number;
  SprintPoles: number;
  SprintWins: number;
  Starts: number;
  Wins: number;
}

export const driverIdToWikiName: Record<string, string> = {
  max_verstappen: 'Max Verstappen',
  hadjar: 'Isack Hadjar',
  leclerc: 'Charles Leclerc',
  hamilton: 'Lewis Hamilton',
  russell: 'George Russell',
  antonelli: 'Andrea Kimi Antonelli',
  gasly: 'Pierre Gasly',
  colapinto: 'Franco Colapinto',
  norris: 'Lando Norris',
  piastri: 'Oscar Piastri',
  sainz: 'Carlos Sainz, Jr.',
  albon: 'Alexander Albon',
  lawson: 'Liam Lawson',
  arvid_lindblad: 'Arvid Lindblad',
  stroll: 'Lance Stroll',
  alonso: 'Fernando Alonso',
  hulkenberg: 'Nico Hülkenberg',
  bortoleto: 'Gabriel Bortoleto',
  ocon: 'Esteban Ocon',
  bearman: 'Oliver Bearman',
  bottas: 'Valtteri Bottas',
  perez: 'Sergio Pérez',
  tsunoda: 'Yuki Tsunoda',
};

// Helper to normalize strings for matching
export function normalizeName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function createEmptyRoundDriverStats(): Partial<DriverStats> {
  return {
    Wins: 0,
    Poles: 0,
    Podiums: 0,
    Entries: 0,
    Starts: 0,
    FastestLaps: 0,
    FrontRows: 0,
    'Grand Chelems': 0,
    HatTricks: 0,
    Laps: 0,
    LapsLed: 0,
    Distance: 0,
    DistanceLed: 0,
    RacesLed: 0,
    Doubles: 0,
    SprintWins: 0,
    SprintPodiums: 0,
    SprintPoles: 0,
    SprintFastestLaps: 0,
    Points: 0,
  };
}

function ensureRoundDriver(
  roundStats: Record<string, Partial<DriverStats>>,
  driverId: string,
): Partial<DriverStats> {
  if (!roundStats[driverId]) {
    roundStats[driverId] = createEmptyRoundDriverStats();
  }
  return roundStats[driverId];
}

function applyQualifyingStats(
  roundStats: Record<string, Partial<DriverStats>>,
  qualiResults: any[],
): void {
  for (const q of qualiResults) {
    const entry = ensureRoundDriver(roundStats, q.driver.driverId);
    const pos = parseInt(q.position, 10);
    if (pos === 1) entry.Poles = 1;
    if (pos <= 2) entry.FrontRows = 1;
  }
}

function isBetterLapTime(
  candidate: string | undefined,
  currentBest: string | null,
): candidate is string {
  if (!candidate) return false;
  return !currentBest || candidate < currentBest;
}

function findSprintFastestLapDriverId(sprintResults: RaceResult[]): string | null {
  const ranked = sprintResults.find((s) => s.FastestLap?.rank === '1');
  if (ranked) return ranked.driver.driverId;

  let bestTime: string | null = null;
  let bestDriverId: string | null = null;
  for (const s of sprintResults) {
    const t = s.FastestLap?.Time?.time;
    if (isBetterLapTime(t, bestTime)) {
      bestTime = t;
      bestDriverId = s.driver.driverId;
    }
  }
  return bestDriverId;
}

function applySingleSprintEntry(entry: Partial<DriverStats>, s: RaceResult): void {
  const pos = parseInt(s.position, 10);
  if (pos === 1) entry.SprintWins = 1;
  if (pos <= 3) entry.SprintPodiums = 1;
  if (parseInt(s.grid, 10) === 1) entry.SprintPoles = 1;
  entry.Points = (entry.Points || 0) + (parseFloat(s.points) || 0);
}

function applySprintStats(
  roundStats: Record<string, Partial<DriverStats>>,
  sprintResults: RaceResult[],
): void {
  if (sprintResults.length === 0) return;
  for (const s of sprintResults) {
    applySingleSprintEntry(ensureRoundDriver(roundStats, s.driver.driverId), s);
  }
  const flDriverId = findSprintFastestLapDriverId(sprintResults);
  if (flDriverId) roundStats[flDriverId].SprintFastestLaps = 1;
}

function applyPoleBonusStats(
  entry: Partial<DriverStats>,
  isPoleWin: boolean,
  isFastestLap: boolean,
): void {
  if (!isPoleWin) return;
  entry.Doubles = 1;
  if (isFastestLap) entry.HatTricks = 1;
}

function applyRaceFinishStats(
  entry: Partial<DriverStats>,
  pos: number,
  positionText: string,
): void {
  if (positionText !== 'W') entry.Starts = 1;
  if (pos === 1) entry.Wins = 1;
  if (pos <= 3) entry.Podiums = 1;
}

function applySingleRaceEntry(
  entry: Partial<DriverStats>,
  r: RaceResult,
  trackLength: number,
): void {
  const pos = parseInt(r.position, 10);
  const laps = parseInt(r.laps, 10) || 0;
  const isFastestLap = r.FastestLap?.rank === '1';

  entry.Entries = 1;
  applyRaceFinishStats(entry, pos, r.positionText);
  entry.Laps = laps;
  entry.Distance = laps * trackLength;
  entry.Points = (entry.Points || 0) + (parseFloat(r.points) || 0);
  if (isFastestLap) entry.FastestLaps = 1;
  applyPoleBonusStats(entry, parseInt(r.grid, 10) === 1 && pos === 1, isFastestLap);
}

function applyRaceResultStats(
  roundStats: Record<string, Partial<DriverStats>>,
  raceResults: RaceResult[],
  trackLength: number,
): void {
  for (const r of raceResults) {
    applySingleRaceEntry(ensureRoundDriver(roundStats, r.driver.driverId), r, trackLength);
  }
}

function isGrandChelem(entry: Partial<DriverStats>, lapsLed: number, totalLaps: number): boolean {
  return (
    entry.Wins === 1 &&
    entry.FastestLaps === 1 &&
    entry.Doubles === 1 &&
    lapsLed === totalLaps &&
    totalLaps > 0
  );
}

function applyLapsLedStats(
  roundStats: Record<string, Partial<DriverStats>>,
  lapsLedMap: Record<string, number>,
  raceResults: RaceResult[],
  trackLength: number,
): void {
  const totalLaps =
    raceResults.length > 0 ? Math.max(...raceResults.map((r) => parseInt(r.laps, 10) || 0)) : 0;
  for (const [driverId, count] of Object.entries(lapsLedMap)) {
    const entry = ensureRoundDriver(roundStats, driverId);
    entry.LapsLed = count;
    entry.DistanceLed = count * trackLength;
    if (count > 0) entry.RacesLed = 1;
    if (isGrandChelem(entry, count, totalLaps)) entry['Grand Chelems'] = 1;
  }
}

function lookupTrackLength(schedule: ScheduleRace[], round: number): number {
  const raceInfo = schedule.find((r) => parseInt(r.round, 10) === round);
  const circuitId = raceInfo?.Circuit?.circuitId;
  return circuitId ? CIRCUIT_LENGTHS[circuitId] || 0 : 0;
}

async function fetchLapsLedMap(
  year: number,
  round: number,
  ctx?: F1ApiContext,
): Promise<Record<string, number>> {
  const lapsLedMap: Record<string, number> = {};
  try {
    const laps = await getLapChart(year, round, ctx);
    for (const lap of laps) {
      const leader = lap.Timings[0]?.driverId;
      if (leader) lapsLedMap[leader] = (lapsLedMap[leader] || 0) + 1;
    }
  } catch (e) {
    console.error(`Failed to fetch lap chart for Round ${round}:`, e);
  }
  return lapsLedMap;
}

// Fetch and calculate stats for a single round of 2026
export async function calculateRoundStats(
  year: number,
  round: number,
  trackLengthParam?: number,
  ctx?: F1ApiContext,
): Promise<Record<string, Partial<DriverStats>>> {
  console.log(`Calculating stats for ${year} Round ${round}...`);

  const [raceResults, qualiResults, schedule] = await Promise.all([
    getRaceResult(year, round, false, ctx).catch(() => []),
    getQualifyingResult(year, round, ctx).catch(() => []),
    trackLengthParam === undefined ? getSchedule(year, ctx).catch(() => []) : Promise.resolve([]),
  ]);

  const trackLength = trackLengthParam ?? lookupTrackLength(schedule, round);
  const sprintResults = await getRaceResult(year, round, true, ctx).catch(() => []);
  const lapsLedMap = raceResults.length > 0 ? await fetchLapsLedMap(year, round, ctx) : {};

  const roundStats: Record<string, Partial<DriverStats>> = {};
  applyQualifyingStats(roundStats, qualiResults);
  applySprintStats(roundStats, sprintResults);
  applyRaceResultStats(roundStats, raceResults, trackLength);
  applyLapsLedStats(roundStats, lapsLedMap, raceResults, trackLength);
  return roundStats;
}

// Check if round stats contain confirmed race results (at least one driver has Entries > 0)
function hasRaceResults(stats: Record<string, Partial<DriverStats>>): boolean {
  return Object.values(stats).some((d) => (d.Entries || 0) > 0);
}

async function readCachedRoundStats(
  kv: any,
  kvKey: string,
  round: number,
): Promise<Record<string, Partial<DriverStats>> | null> {
  const cached = await kv.get(kvKey);
  if (!cached) return null;
  try {
    const parsed = JSON.parse(cached);
    if (hasRaceResults(parsed)) return parsed;
    console.warn(`Cached round ${round} stats have no race results (Entries=0). Recomputing...`);
  } catch (e) {
    console.error('Failed to parse cached round stats:', e);
  }
  return null;
}

async function cacheRoundStatsIfConfirmed(
  kv: any,
  kvKey: string,
  round: number,
  computed: Record<string, Partial<DriverStats>>,
): Promise<void> {
  if (Object.keys(computed).length === 0) return;
  if (!hasRaceResults(computed)) {
    console.warn(
      `Round ${round} stats not cached: no race results yet (only qualifying/sprint data).`,
    );
    return;
  }
  if (!kv) return;
  await trackedKvPut(kv, kvKey, JSON.stringify(computed));
  console.log(`Cached stats for Round ${round} in KV (race results confirmed).`);
}

export interface RoundStatsOptions {
  env: any;
  year: number;
  round: number;
  trackLength?: number;
  forceRefresh?: boolean;
  ctx?: F1ApiContext;
}

// Get or calculate round stats with Cloudflare KV caching
export async function getRoundStatsCached(
  opts: RoundStatsOptions,
): Promise<Record<string, Partial<DriverStats>>> {
  const { env, year, round, trackLength, forceRefresh = false, ctx } = opts;
  const kv = env?.F1_WIKI_STATE;
  const kvKey = `2026_stats_round_${round}`;

  if (forceRefresh && kv) {
    await kv.delete(kvKey);
    console.log(`Force-refreshed: deleted KV key ${kvKey}`);
  }
  if (!forceRefresh && kv) {
    const cached = await readCachedRoundStats(kv, kvKey, round);
    if (cached) return cached;
  }

  const computed = await calculateRoundStats(year, round, trackLength, ctx);
  await cacheRoundStatsIfConfirmed(kv, kvKey, round, computed);
  return computed;
}

function createEmptyCumulativeDriverStats(): DriverStats {
  return {
    Championships: 0,
    Distance: 0,
    DistanceLed: 0,
    Doubles: 0,
    Entries: 0,
    FastestLaps: 0,
    FrontRows: 0,
    'Grand Chelems': 0,
    HatTricks: 0,
    Laps: 0,
    LapsLed: 0,
    Podiums: 0,
    Points: 0,
    Poles: 0,
    RacesLed: 0,
    SprintFastestLaps: 0,
    SprintPodiums: 0,
    SprintPoles: 0,
    SprintWins: 0,
    Starts: 0,
    Wins: 0,
  };
}

async function clearStatsCacheUpToRound(kv: any, upToRound: number): Promise<void> {
  if (!kv) return;
  console.log(`Force refresh: clearing cached stats for rounds 1-${upToRound}...`);
  for (let r = 1; r <= upToRound; r++) {
    await kv.delete(`2026_stats_round_${r}`).catch(() => {});
    await kv.delete(`2026_cumulative_stats_up_to_${r}`).catch(() => {});
  }
}

async function readJsonFromKv<T>(kv: any, key: string, label: string): Promise<T | null> {
  if (!kv) return null;
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    console.error(`Failed to parse ${label}:`, e);
    return null;
  }
}

function mergeRoundIntoCumulative(
  cumulative: Record<string, DriverStats>,
  roundData: Record<string, Partial<DriverStats>>,
): void {
  for (const [driverId, stats] of Object.entries(roundData)) {
    if (!cumulative[driverId]) cumulative[driverId] = createEmptyCumulativeDriverStats();
    for (const [statKey, value] of Object.entries(stats)) {
      const k = statKey as keyof DriverStats;
      cumulative[driverId][k] += value as number;
    }
  }
}

async function loadIncrementalBaseStats(
  kv: any,
  upToRound: number,
  forceRefresh: boolean,
): Promise<{ cumulative: Record<string, DriverStats>; startRound: number }> {
  if (forceRefresh || upToRound <= 1) return { cumulative: {}, startRound: 1 };
  const prevKey = `2026_cumulative_stats_up_to_${upToRound - 1}`;
  const prev = await readJsonFromKv<Record<string, DriverStats>>(
    kv,
    prevKey,
    'prev cumulative stats',
  );
  if (!prev) return { cumulative: {}, startRound: 1 };
  console.log(
    `Found cumulative stats up to Round ${upToRound - 1} in KV. Incremental build starting from Round ${upToRound}.`,
  );
  return { cumulative: prev, startRound: upToRound };
}

async function resolveSeasonSchedule(
  schedule: ScheduleRace[] | undefined,
  needsSchedule: boolean,
  ctx?: F1ApiContext,
): Promise<ScheduleRace[]> {
  if (schedule?.length) return schedule;
  if (!needsSchedule) return [];
  return getSchedule(2026, ctx).catch(() => []);
}

type CumulativeBaseResult =
  | { cached: true; data: Record<string, DriverStats> }
  | { cached: false; cumulative: Record<string, DriverStats>; startRound: number };

async function prepareCumulativeBase(
  kv: any,
  targetKey: string,
  upToRound: number,
  forceRefresh: boolean,
): Promise<CumulativeBaseResult> {
  if (forceRefresh) {
    await clearStatsCacheUpToRound(kv, upToRound);
    return { cached: false, cumulative: {}, startRound: 1 };
  }
  const direct = await readJsonFromKv<Record<string, DriverStats>>(
    kv,
    targetKey,
    'cached cumulative stats',
  );
  if (direct) return { cached: true, data: direct };
  const loaded = await loadIncrementalBaseStats(kv, upToRound, false);
  return { cached: false, ...loaded };
}

async function persistCumulativeStats(
  kv: any,
  targetKey: string,
  upToRound: number,
  cumulative: Record<string, DriverStats>,
): Promise<void> {
  if (!kv || Object.keys(cumulative).length === 0) return;
  await trackedKvPut(kv, targetKey, JSON.stringify(cumulative));
  console.log(`Saved cumulative stats up to Round ${upToRound} in KV.`);
}

export interface CumulativeStatsOptions {
  env: any;
  upToRound: number;
  forceRefresh?: boolean;
  ctx?: F1ApiContext;
  schedule?: ScheduleRace[];
}

// Get cumulative 2026 stats up to a specific round
export async function get2026CumulativeStats(
  opts: CumulativeStatsOptions,
): Promise<Record<string, DriverStats>> {
  const { env, upToRound, forceRefresh = false, ctx, schedule } = opts;
  if (upToRound <= 0) return {};

  const kv = env?.F1_WIKI_STATE;
  const targetKey = `2026_cumulative_stats_up_to_${upToRound}`;
  const base = await prepareCumulativeBase(kv, targetKey, upToRound, forceRefresh);
  if (base.cached) return base.data;

  const { cumulative, startRound } = base;
  const seasonSchedule = await resolveSeasonSchedule(schedule, startRound <= upToRound, ctx);
  for (let r = startRound; r <= upToRound; r++) {
    const trackLength = lookupTrackLength(seasonSchedule, r);
    const roundData = await getRoundStatsCached({
      env,
      year: 2026,
      round: r,
      trackLength,
      forceRefresh,
      ctx,
    }).catch(() => ({}));
    mergeRoundIntoCumulative(cumulative, roundData);
  }

  await persistCumulativeStats(kv, targetKey, upToRound, cumulative);
  return cumulative;
}

// Helper to format float values or expressions properly
function formatStatValue(templateName: string, value: number): string {
  if (templateName === 'Distance' || templateName === 'DistanceLed') {
    return Math.round(value).toString();
  }
  return value.toString();
}

// Helper to format a driver line
function formatDriverLine(wikiName: string, valueStr: string): string {
  const paddedName = wikiName.padEnd(34, ' ');
  return `| ${paddedName} = ${valueStr}`;
}

// Helper to get a numerical sort value from a wikitext value string
function getSortValue(valStr: string): number {
  const exprMatch = valStr.match(/\{\{#expr:\s*([\d.]+)/);
  if (exprMatch) {
    return parseFloat(exprMatch[1]);
  }
  if (valStr.includes('{{') || valStr.includes('{{{')) {
    const leadingNumMatch = valStr.match(/^\s*([\d.]+)/);
    if (leadingNumMatch) {
      return parseFloat(leadingNumMatch[1]);
    }
    return 0;
  }
  const clean = valStr.replace(/[^0-9.-]/g, '');
  const parsed = parseFloat(clean);
  return isNaN(parsed) ? 0 : parsed;
}

interface StatUpdateEntry {
  driver: string;
  oldValue: string;
  newValue: string;
}

function wrapPointsExpr(rawExprOrBase: string): string {
  const trimmed = rawExprOrBase.trim();
  const inner =
    trimmed.startsWith('{{#expr:') && trimmed.endsWith('}}')
      ? trimmed.slice(8, -2).trim()
      : trimmed;
  return `{{#expr: ${inner} + {{Career Results/Points/2026|{{{1}}}}} }}`;
}

function computeTemplateDriverValue(
  templateName: string,
  baseValStr: string,
  addedVal: number,
  currentValue: string,
): string {
  if (templateName !== 'Points') {
    const baseVal = parseFloat(baseValStr) || 0;
    return formatStatValue(templateName, baseVal + addedVal);
  }
  if (currentValue.includes('Career Results/Points/2026')) {
    return currentValue;
  }
  if (currentValue.startsWith('{{#expr:') && currentValue.endsWith('}}')) {
    return wrapPointsExpr(currentValue);
  }
  return wrapPointsExpr(baseValStr);
}

function findTemplateSectionMarkers(lines: string[]): { currentIdx: number; otherIdx: number } {
  let currentIdx = -1;
  let otherIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/<!--\s*CURRENT DRIVERS\s*-->/i.test(lines[i])) currentIdx = i;
    else if (/<!--\s*OTHER DRIVERS\s*-->/i.test(lines[i])) otherIdx = i;
  }
  return { currentIdx, otherIdx };
}

function findOtherDriversEndLine(lines: string[], otherIdx: number): number {
  for (let i = otherIdx + 1; i < lines.length; i++) {
    if (lines[i].includes('#default') || lines[i].includes('}}</includeonly>')) return i;
  }
  return lines.length;
}

function computeFallbackDriverValue(
  templateName: string,
  currentValue: string,
  baseValStr: string,
  addedVal: number,
): string | null {
  if (templateName !== 'Points') {
    return formatStatValue(templateName, (parseFloat(baseValStr) || 0) + addedVal);
  }
  const trimmedVal = currentValue.trim();
  if (trimmedVal.startsWith('{{#expr:') && trimmedVal.endsWith('}}')) {
    if (trimmedVal.includes('Career Results/Points/2026')) return null;
    return wrapPointsExpr(trimmedVal);
  }
  return wrapPointsExpr(String(parseFloat(trimmedVal) || 0));
}

function getStatEntryValues(
  templateName: string,
  driverId: string,
  wikiName: string,
  cumulative2026Stats: Record<string, DriverStats>,
): { baseValStr: string; addedVal: number } {
  const baseValStr = BASE_STATS_2025[templateName]?.[wikiName] || '0';
  const addedVal = cumulative2026Stats[driverId]?.[templateName as keyof DriverStats] || 0;
  return { baseValStr, addedVal };
}

function formatMissingFallbackValue(
  templateName: string,
  baseValStr: string,
  addedVal: number,
): string | null {
  const totalVal = (parseFloat(baseValStr) || 0) + addedVal;
  const hasBase = baseValStr !== '0' && baseValStr !== '';
  if (totalVal <= 0 && !hasBase) return null;
  return templateName === 'Points'
    ? wrapPointsExpr(baseValStr)
    : formatStatValue(templateName, totalVal);
}

function buildFallbackEntriesToInsert(
  templateName: string,
  cumulative2026Stats: Record<string, DriverStats>,
  processedDrivers: Set<string>,
  updates: StatUpdateEntry[],
): string {
  let entries = '';
  for (const driverId of Object.keys(driverIdToWikiName)) {
    const wikiName = driverIdToWikiName[driverId];
    if (processedDrivers.has(wikiName)) continue;
    const { baseValStr, addedVal } = getStatEntryValues(
      templateName,
      driverId,
      wikiName,
      cumulative2026Stats,
    );
    const valueStr = formatMissingFallbackValue(templateName, baseValStr, addedVal);
    if (valueStr === null) continue;

    entries += `\n| ${wikiName.padEnd(34, ' ')} = ${valueStr}`;
    processedDrivers.add(wikiName);
    updates.push({ driver: wikiName, oldValue: '(none)', newValue: valueStr });
  }
  return entries;
}

function matchDriverIdByWikiName(name: string): string | undefined {
  const target = normalizeName(name);
  return Object.keys(driverIdToWikiName).find(
    (id) => normalizeName(driverIdToWikiName[id]) === target,
  );
}

interface FallbackUpdateContext {
  templateName: string;
  cumulative2026Stats: Record<string, DriverStats>;
  processedDrivers: Set<string>;
  updates: StatUpdateEntry[];
}

function updateFallbackLine(
  line: string,
  ctx: FallbackUpdateContext,
): { line: string; changed: boolean } {
  const parsed = parsePipeParamLine(line);
  if (!parsed) return { line, changed: false };
  const matchedDriverId = matchDriverIdByWikiName(parsed.name);
  if (!matchedDriverId) return { line, changed: false };

  const wikiName = driverIdToWikiName[matchedDriverId];
  ctx.processedDrivers.add(wikiName);
  const { baseValStr, addedVal } = getStatEntryValues(
    ctx.templateName,
    matchedDriverId,
    wikiName,
    ctx.cumulative2026Stats,
  );
  const newValueStr = computeFallbackDriverValue(
    ctx.templateName,
    parsed.value,
    baseValStr,
    addedVal,
  );
  if (newValueStr === null || parsed.value === newValueStr) return { line, changed: false };

  ctx.updates.push({ driver: wikiName, oldValue: parsed.value, newValue: newValueStr });
  return {
    line: `${parsed.prefix}${parsed.name.padEnd(34, ' ')}${parsed.separator}${newValueStr}${parsed.suffix}`,
    changed: true,
  };
}

function updateTemplateContentFallback(
  templateName: string,
  lines: string[],
  cumulative2026Stats: Record<string, DriverStats>,
  updates: StatUpdateEntry[],
): { wikitext: string; changed: boolean; updates: StatUpdateEntry[] } {
  console.warn(
    `Could not find CURRENT DRIVERS or OTHER DRIVERS markers in ${templateName}. Falling back.`,
  );
  let changed = false;
  const processedDrivers = new Set<string>();
  const ctx: FallbackUpdateContext = {
    templateName,
    cumulative2026Stats,
    processedDrivers,
    updates,
  };

  const newLines = lines.map((line) => {
    const res = updateFallbackLine(line, ctx);
    if (res.changed) changed = true;
    return res.line;
  });

  let finalWikitext = newLines.join('\n');
  const markerIdx = finalWikitext.indexOf('<!-- CURRENT DRIVERS -->');
  if (markerIdx !== -1) {
    const insertPos = finalWikitext.indexOf('\n', markerIdx + '<!-- CURRENT DRIVERS -->'.length);
    const entriesToInsert = buildFallbackEntriesToInsert(
      templateName,
      cumulative2026Stats,
      processedDrivers,
      updates,
    );
    if (entriesToInsert) {
      finalWikitext =
        finalWikitext.slice(0, insertPos) + entriesToInsert + finalWikitext.slice(insertPos);
      changed = true;
    }
  }
  return { wikitext: finalWikitext, changed, updates };
}

function collectExistingTemplateDrivers(
  lines: string[],
  startLine: number,
  endLine: number,
  skipLine: number,
): Map<string, { originalName: string; originalValue: string }> {
  const existing = new Map<string, { originalName: string; originalValue: string }>();
  for (let i = startLine; i < endLine; i++) {
    if (i === skipLine) continue;
    const parsed = parsePipeParamLine(lines[i]);
    if (parsed) {
      existing.set(normalizeName(parsed.name), {
        originalName: parsed.name,
        originalValue: parsed.value,
      });
    }
  }
  return existing;
}

function buildCurrentDriversList(
  templateName: string,
  cumulative2026Stats: Record<string, DriverStats>,
  existingTemplateDrivers: Map<string, { originalName: string; originalValue: string }>,
  updates: StatUpdateEntry[],
): { wikiName: string; valueStr: string; sortValue: number }[] {
  return Object.keys(driverIdToWikiName).map((driverId) => {
    const wikiName = driverIdToWikiName[driverId];
    const { baseValStr, addedVal } = getStatEntryValues(
      templateName,
      driverId,
      wikiName,
      cumulative2026Stats,
    );
    const currentValue = existingTemplateDrivers.get(normalizeName(wikiName))?.originalValue || '';
    const valueStr = computeTemplateDriverValue(templateName, baseValStr, addedVal, currentValue);
    if (currentValue !== valueStr) {
      updates.push({ driver: wikiName, oldValue: currentValue || '(none)', newValue: valueStr });
    }
    return { wikiName, valueStr, sortValue: getSortValue(baseValStr) + addedVal };
  });
}

// Parse and update a single template's wikitext content
export function updateTemplateContent(
  templateName: string,
  currentWikitext: string,
  cumulative2026Stats: Record<string, DriverStats>,
): { wikitext: string; changed: boolean; updates: StatUpdateEntry[] } {
  const lines = currentWikitext.split('\n');
  const updates: StatUpdateEntry[] = [];
  const { currentIdx, otherIdx } = findTemplateSectionMarkers(lines);
  if (currentIdx === -1 || otherIdx === -1) {
    return updateTemplateContentFallback(templateName, lines, cumulative2026Stats, updates);
  }

  const otherEndIdx = findOtherDriversEndLine(lines, otherIdx);
  const currentDriverNames = new Set(Object.values(driverIdToWikiName).map(normalizeName));
  const existingTemplateDrivers = collectExistingTemplateDrivers(
    lines,
    currentIdx + 1,
    otherEndIdx,
    otherIdx,
  );
  const currentDriversList = buildCurrentDriversList(
    templateName,
    cumulative2026Stats,
    existingTemplateDrivers,
    updates,
  );

  const otherDriversList = Array.from(existingTemplateDrivers.entries())
    .filter(([normalized]) => !currentDriverNames.has(normalized))
    .map(([, info]) => ({
      wikiName: info.originalName,
      valueStr: info.originalValue,
      sortValue: getSortValue(info.originalValue),
    }));

  const byValueThenName = (
    a: { sortValue: number; wikiName: string },
    b: { sortValue: number; wikiName: string },
  ) => b.sortValue - a.sortValue || a.wikiName.localeCompare(b.wikiName);
  currentDriversList.sort(byValueThenName);
  otherDriversList.sort(byValueThenName);

  const finalWikitext = [
    ...lines.slice(0, currentIdx + 1),
    ...currentDriversList.map((d) => formatDriverLine(d.wikiName, d.valueStr)),
    lines[otherIdx],
    ...otherDriversList.map((d) => formatDriverLine(d.wikiName, d.valueStr)),
    ...lines.slice(otherEndIdx),
  ].join('\n');

  return { wikitext: finalWikitext, changed: finalWikitext !== currentWikitext, updates };
}

/** Build the wikitext a stats template should have after applying cumulative stats and correction line. */
export function prepareStatsTemplateUpdate(
  templateName: string,
  currentWikitext: string,
  cumulative2026Stats: Record<string, DriverStats>,
  correction?: { year: number; raceName: string; winnerCode: string },
): { wikitext: string; changed: boolean } {
  const updated = updateTemplateContent(templateName, currentWikitext, cumulative2026Stats);
  let wikitext = updated.wikitext;
  if (correction?.raceName) {
    wikitext = updateCorrectionText(
      wikitext,
      correction.year,
      correction.raceName,
      correction.winnerCode,
    );
  }
  return {
    wikitext,
    changed: currentWikitext.trim() !== wikitext.trim(),
  };
}

// Helper to update the correction text in noinclude
export function updateCorrectionText(
  wikitext: string,
  year: number,
  raceName: string,
  winnerCode: string,
): string {
  // Matches ''Correct as of {{F1 GP|YEAR|GP_NAME}} (WINNER_CODE)'' or similar
  const regex = /Correct as of \{\{F1 GP\|[^}]+\}\}(?:\s+\([A-Z]{3}\))?/gi;
  const newText = `Correct as of {{F1 GP|${year}|${raceName.replace(' Grand Prix', '')}}} (${winnerCode})`;
  if (regex.test(wikitext)) {
    return wikitext.replace(regex, newText);
  }
  return wikitext;
}
