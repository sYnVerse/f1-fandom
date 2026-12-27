import { driverIdToWikiName, normalizeName } from './stats';

// 2026 Calendar round-to-slug mapping on StatsF1
const ROUND_TO_STATS_F1_SLUG: Record<number, string> = {
  1: 'australie',
  2: 'chine',
  3: 'japon',
  4: 'miami',
  5: 'canada',
  6: 'monaco',
  7: 'barcelone-catalogne',
  8: 'autriche',
  9: 'grande-bretagne',
  10: 'belgique',
  11: 'hongrie',
  12: 'pays-bas',
  13: 'italie',
  14: 'espagne',
  15: 'azerbaidjan',
  16: 'singapour',
  17: 'etats-unis',
  18: 'mexico-city',
  19: 'sao-paulo',
  20: 'las-vegas',
  21: 'qatar',
  22: 'abou-dhabi',
};

export interface StatsF1DriverResult {
  position: string; // e.g., "1", "2", "ab", "np", "dsq", "nc"
  driverNumber: string;
  driverName: string;
  driverId: string | null;
  team: string;
  laps: number;
  points: number;
  status: string; // e.g., "Finished", "Retired", "Liquid leak", etc.
}

export interface StatsF1VerificationReport {
  round: number;
  slug: string;
  success: boolean;
  message: string;
  results: StatsF1DriverResult[];
  mismatches: string[];
}

// Clean HTML tags and whitespace
function cleanText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#176;/g, '°')
    .replace(/\s+/g, ' ')
    .trim();
}

function lastToken(value: string): string {
  const tokens = value.split(/\s+/);
  return tokens[tokens.length - 1];
}

function matchesSainzAlias(wikiName: string, normStats: string, lastStatsToken: string): boolean {
  return (
    wikiName === 'Carlos Sainz, Jr.' && (lastStatsToken === 'sainz' || normStats.includes('sainz'))
  );
}

// Map StatsF1 driver name to our driver ID
export function findDriverId(statsF1Name: string): string | null {
  const normStats = normalizeName(statsF1Name);
  const entries = Object.entries(driverIdToWikiName);

  const exact = entries.find(([id, wikiName]) => {
    const normWiki = normalizeName(wikiName);
    return normStats === normWiki || normStats === id;
  });
  if (exact) return exact[0];

  const partial = entries.find(([, wikiName]) => {
    const normWiki = normalizeName(wikiName);
    return normWiki.includes(normStats) || normStats.includes(normWiki);
  });
  if (partial) return partial[0];

  const lastStatsToken = lastToken(normStats);
  const byLastName = entries.find(([, wikiName]) => {
    const lastWikiToken = lastToken(normalizeName(wikiName));
    return (
      lastStatsToken === lastWikiToken || matchesSainzAlias(wikiName, normStats, lastStatsToken)
    );
  });
  return byLastName ? byLastName[0] : null;
}

const STATS_F1_STATUS_BY_POS: Record<string, string> = {
  np: 'Did Not Start',
  nq: 'Did Not Qualify',
  dsq: 'Disqualified',
  nc: 'Not Classified',
};

function resolveStatsF1Status(pos: string, statusRaw: string): string {
  if (pos === 'ab') return statusRaw || 'Retired';
  return STATS_F1_STATUS_BY_POS[pos] || 'Finished';
}

function isHeaderTableRow(rowContent: string): boolean {
  return (
    rowContent.includes('<thead>') || rowContent.includes('Pos ') || rowContent.includes('Driver ')
  );
}

function extractTableCells(rowContent: string): string[] {
  const tdRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
  const cells: string[] = [];
  let tdMatch: RegExpExecArray | null;
  while ((tdMatch = tdRegex.exec(rowContent)) !== null) {
    cells.push(tdMatch[1]);
  }
  return cells;
}

function parseStatsF1Row(rowContent: string): StatsF1DriverResult | null {
  if (isHeaderTableRow(rowContent)) return null;
  const cells = extractTableCells(rowContent);
  if (cells.length < 8) return null;

  const driverNameRaw = cleanText(cells[2]);
  if (!driverNameRaw) return null;

  const position = cleanText(cells[0]);
  return {
    position,
    driverNumber: cleanText(cells[1]),
    driverName: driverNameRaw,
    driverId: findDriverId(driverNameRaw),
    team: cleanText(cells[3]),
    laps: parseInt(cleanText(cells[5]), 10) || 0,
    points: parseFloat(cleanText(cells[7]).replace(/\s/g, '')) || 0,
    status: resolveStatsF1Status(position, cleanText(cells[6])),
  };
}

function parseStatsF1TableHtml(html: string): StatsF1DriverResult[] {
  const tableMatch = html.match(/<table[^>]*id="[^"]*GV_Stats"[^>]*>([\s\S]*?)<\/table>/i);
  if (!tableMatch) {
    throw new Error(`Could not find classification table in StatsF1 page.`);
  }
  const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const results: StatsF1DriverResult[] = [];
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRegex.exec(tableMatch[1])) !== null) {
    const parsed = parseStatsF1Row(trMatch[1]);
    if (parsed) results.push(parsed);
  }
  return results;
}

// Fetch and parse classification page from StatsF1
export async function getStatsF1Results(round: number): Promise<StatsF1DriverResult[]> {
  const slug = ROUND_TO_STATS_F1_SLUG[round];
  if (!slug) {
    throw new Error(`Round ${round} is out of bounds for the 2026 season.`);
  }

  const url = `https://www.statsf1.com/en/2026/${slug}/classement.aspx`;
  console.log(`Fetching StatsF1 results from: ${url}`);

  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
  });

  if (!res.ok) {
    throw new Error(`StatsF1 returned HTTP ${res.status}: ${res.statusText}`);
  }

  return parseStatsF1TableHtml(await res.text());
}

interface PositionPair {
  jolpiPos: string;
  statsF1Pos: string;
}

const STATS_F1_POSITION_ALIASES: Record<string, string[]> = {
  R: ['ab', 'nc'],
  D: ['dsq'],
  W: ['np'],
};

function positionsMatch({ jolpiPos, statsF1Pos }: PositionPair): boolean {
  const sPos = statsF1Pos.toLowerCase();
  const aliases = STATS_F1_POSITION_ALIASES[jolpiPos];
  return aliases ? aliases.includes(sPos) : jolpiPos === sPos;
}

function collectJolpiMismatches(
  jolpiEntry: any,
  statsF1Map: Map<string, StatsF1DriverResult>,
  mismatches: string[],
): void {
  const driverId = jolpiEntry.driver.driverId;
  const wikiName = driverIdToWikiName[driverId] || driverId;
  const jPos = jolpiEntry.positionText || jolpiEntry.position;
  const jPts = parseFloat(jolpiEntry.points) || 0;

  const sResult = statsF1Map.get(driverId);
  if (!sResult) {
    mismatches.push(
      `Driver ${wikiName} (${driverId}) is present in Jolpi results but missing in StatsF1.`,
    );
    return;
  }

  if (!positionsMatch({ jolpiPos: jPos, statsF1Pos: sResult.position })) {
    mismatches.push(
      `${wikiName} position mismatch: Jolpi="${jPos}", StatsF1="${sResult.position}"`,
    );
  }
  if (jPts !== sResult.points) {
    mismatches.push(`${wikiName} points mismatch: Jolpi=${jPts}, StatsF1=${sResult.points}`);
  }
}

function buildStatsF1ResultMap(
  statsF1Results: StatsF1DriverResult[],
): Map<string, StatsF1DriverResult> {
  const map = new Map<string, StatsF1DriverResult>();
  for (const entry of statsF1Results) {
    if (entry.driverId) map.set(entry.driverId, entry);
  }
  return map;
}

function collectMissingInJolpi(
  jolpiResults: any[],
  statsF1Results: StatsF1DriverResult[],
): string[] {
  const jolpiDriverIds = new Set(jolpiResults.map((j) => j.driver.driverId));
  return statsF1Results
    .filter((s) => s.driverId && !jolpiDriverIds.has(s.driverId))
    .map((s) => {
      const id = s.driverId as string;
      const wikiName = driverIdToWikiName[id] || s.driverName;
      return `Driver ${wikiName} (${id}) is present in StatsF1 results but missing in Jolpi.`;
    });
}

// Compare Jolpi API results against StatsF1 results
export function verifyResults(
  jolpiResults: any[],
  statsF1Results: StatsF1DriverResult[],
): { success: boolean; mismatches: string[] } {
  if (jolpiResults.length === 0 && statsF1Results.length === 0) {
    return { success: true, mismatches: [] };
  }
  if (jolpiResults.length === 0 || statsF1Results.length === 0) {
    return {
      success: false,
      mismatches: [
        `Result counts mismatch: Jolpi=${jolpiResults.length}, StatsF1=${statsF1Results.length}`,
      ],
    };
  }

  const statsF1Map = buildStatsF1ResultMap(statsF1Results);
  const mismatches: string[] = [];
  for (const j of jolpiResults) {
    collectJolpiMismatches(j, statsF1Map, mismatches);
  }
  mismatches.push(...collectMissingInJolpi(jolpiResults, statsF1Results));

  return { success: mismatches.length === 0, mismatches };
}
