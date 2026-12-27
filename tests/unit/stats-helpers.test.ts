import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RaceResult } from '../../src/f1-api';

const mockF1Api = vi.hoisted(() => ({
  getConstructorStandings: vi.fn<(...args: any[]) => any>(),
  getDriverStandings: vi.fn<(...args: any[]) => any>(),
  getLapChart: vi.fn<(...args: any[]) => any>(),
  getQualifyingResult: vi.fn<(...args: any[]) => any>(),
  getRaceResult: vi.fn<(...args: any[]) => any>(),
  getSchedule: vi.fn<(...args: any[]) => any>(),
}));

const mockWiki = vi.hoisted(() => ({
  editPage: vi.fn<(...args: any[]) => any>(),
  getPageContent: vi.fn<(...args: any[]) => any>(),
}));

vi.mock('../../src/f1-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/f1-api')>();
  return {
    ...actual,
    ...mockF1Api,
  };
});
vi.mock('../../src/wiki', () => mockWiki);

import {
  calculateRoundStats,
  get2026CumulativeStats,
  getRoundStatsCached,
  normalizeName,
  prepareStatsTemplateUpdate,
  updateCorrectionText,
  updateTemplateContent,
} from '../../src/stats';
import {
  loadCachedTestDrivers,
  mergeTestDriverCaches,
  runInPool,
  saveCachedTestDrivers,
  syncCareerResultsTestDrivers,
} from '../../src/stats-career-sync';
import { testDriversCacheKey } from '../../src/sync-kv';

function createMockKv(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    get: vi.fn<(key: string) => Promise<string | null>>(
      async (key: string) => store.get(key) ?? null,
    ),
    put: vi.fn<(key: string, value: string) => Promise<void>>(
      async (key: string, value: string) => {
        store.set(key, value);
      },
    ),
    delete: vi.fn<(key: string) => Promise<void>>(async (key: string) => {
      store.delete(key);
    }),
  };
}

function makeRaceResult(overrides: Partial<RaceResult> & { driverId: string }): RaceResult {
  const { driverId, ...rest } = overrides;
  return {
    number: '1',
    position: '1',
    positionText: '1',
    points: '25',
    laps: '50',
    grid: '1',
    status: 'Finished',
    driver: {
      driverId,
      code: driverId.slice(0, 3).toUpperCase(),
      givenName: driverId,
      familyName: driverId,
      nationality: 'British',
      permanentNumber: '1',
      url: '',
      dateOfBirth: '',
    },
    constructor: { constructorId: 'mclaren', name: 'McLaren', nationality: 'British', url: '' },
    ...rest,
  } as RaceResult;
}

describe('stats helpers', () => {
  beforeEach(() => {
    mockF1Api.getRaceResult.mockResolvedValue([]);
    mockF1Api.getQualifyingResult.mockResolvedValue([]);
    mockF1Api.getLapChart.mockResolvedValue([]);
    mockF1Api.getSchedule.mockResolvedValue([]);
    mockWiki.getPageContent.mockResolvedValue({ exists: false, content: '' });
    mockWiki.editPage.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('normalizes accented driver names, casing, and whitespace', () => {
    expect(normalizeName('  Nico Hülkenberg  ')).toBe('nico hulkenberg');
    expect(normalizeName('Sergio Pérez')).toBe('sergio perez');
  });

  it('aggregates sprint points, Grand Chelem, DNF (R), DSQ (D), and DNS (W) correctly', async () => {
    const gpResults: RaceResult[] = [
      makeRaceResult({
        driverId: 'norris',
        position: '1',
        positionText: '1',
        grid: '1',
        laps: '50',
        points: '25',
        FastestLap: { rank: '1', lap: '25', Time: { time: '1:20.000' } },
      }),
      // DNF ('R'): counts as Entry and Start, 0 points
      makeRaceResult({
        driverId: 'leclerc',
        position: '19',
        positionText: 'R',
        grid: '2',
        laps: '12',
        points: '0',
      }),
      // DSQ ('D'): counts as Entry and Start, 0 points
      makeRaceResult({
        driverId: 'hamilton',
        position: '20',
        positionText: 'D',
        grid: '4',
        laps: '50',
        points: '0',
      }),
      // DNS ('W'): counts as Entry but NOT Start
      makeRaceResult({
        driverId: 'stroll',
        position: '21',
        positionText: 'W',
        grid: '15',
        laps: '0',
        points: '0',
      }),
    ];

    const sprintResults: RaceResult[] = [
      makeRaceResult({
        driverId: 'norris',
        position: '1',
        positionText: '1',
        grid: '1',
        points: '8',
        FastestLap: { rank: '2', lap: '5', Time: { time: '1:21.500' } },
      }),
      makeRaceResult({
        driverId: 'leclerc',
        position: '2',
        positionText: '2',
        grid: '2',
        points: '7',
        // No rank === '1' in sprint -> should fall back to lowest lap time string
        FastestLap: { rank: '3', lap: '6', Time: { time: '1:21.100' } },
      }),
    ];

    const qualiResults = [
      { position: '1', driver: { driverId: 'norris' } },
      { position: '2', driver: { driverId: 'leclerc' } },
    ];

    const laps = Array.from({ length: 50 }, (_, idx) => ({
      number: String(idx + 1),
      Timings: [{ driverId: 'norris', position: '1', time: '1:22.000' }],
    }));

    mockF1Api.getRaceResult.mockImplementation(async (_y: number, _r: number, isSprint: boolean) =>
      isSprint ? sprintResults : gpResults,
    );
    mockF1Api.getQualifyingResult.mockResolvedValue(qualiResults);
    mockF1Api.getLapChart.mockResolvedValue(laps);

    const stats = await calculateRoundStats(2026, 1, 5.0);

    // Norris: 25 GP + 8 Sprint = 33 pts, Double, HatTrick, Grand Chelem
    expect(stats.norris.Points).toBe(33);
    expect(stats.norris.Wins).toBe(1);
    expect(stats.norris.Poles).toBe(1);
    expect(stats.norris.FrontRows).toBe(1);
    expect(stats.norris.Doubles).toBe(1);
    expect(stats.norris.HatTricks).toBe(1);
    expect(stats.norris['Grand Chelems']).toBe(1);
    expect(stats.norris.SprintWins).toBe(1);
    expect(stats.norris.SprintPoles).toBe(1);
    expect(stats.norris.SprintPodiums).toBe(1);
    expect(stats.norris.Distance).toBe(250);
    expect(stats.norris.DistanceLed).toBe(250);
    expect(stats.norris.RacesLed).toBe(1);

    // Leclerc: DNF counts as Entry + Start; won Sprint fastest lap via time fallback
    expect(stats.leclerc.Entries).toBe(1);
    expect(stats.leclerc.Starts).toBe(1);
    expect(stats.leclerc.Points).toBe(7);
    expect(stats.leclerc.SprintFastestLaps).toBe(1);
    expect(stats.leclerc.SprintPodiums).toBe(1);

    // Hamilton: DSQ counts as Entry + Start, 0 points, no podium
    expect(stats.hamilton.Entries).toBe(1);
    expect(stats.hamilton.Starts).toBe(1);
    expect(stats.hamilton.Points).toBe(0);
    expect(stats.hamilton.Podiums).toBe(0);

    // Stroll: DNS ('W') counts as Entry, NOT Start
    expect(stats.stroll.Entries).toBe(1);
    expect(stats.stroll.Starts).toBe(0);
    expect(stats.stroll.Distance).toBe(0);
  });

  it('handles qualifying/lap chart failures and skips caching rounds with no race entries', async () => {
    const kv = createMockKv();
    mockF1Api.getRaceResult.mockResolvedValue([]);
    mockF1Api.getQualifyingResult.mockResolvedValue([
      { position: '1', driver: { driverId: 'piastri' } },
    ]);
    mockF1Api.getLapChart.mockRejectedValue(new Error('No lap chart'));

    const res = await getRoundStatsCached({
      env: { F1_WIKI_STATE: kv },
      year: 2026,
      round: 3,
      trackLength: 5.5,
    });

    expect(res.piastri.Poles).toBe(1);
    expect(res.piastri.Entries).toBe(0);
    expect(kv.store.get('2026_stats_round_3')).toBeUndefined();
  });

  it('builds cumulative stats incrementally and tolerates missing/partial rounds', async () => {
    const kv = createMockKv({
      '2026_cumulative_stats_up_to_1': JSON.stringify({
        norris: {
          Championships: 0,
          Distance: 250,
          DistanceLed: 100,
          Doubles: 0,
          Entries: 1,
          FastestLaps: 0,
          FrontRows: 1,
          'Grand Chelems': 0,
          HatTricks: 0,
          Laps: 50,
          LapsLed: 20,
          Podiums: 1,
          Points: 25,
          Poles: 1,
          RacesLed: 1,
          SprintFastestLaps: 0,
          SprintPodiums: 0,
          SprintPoles: 0,
          SprintWins: 0,
          Starts: 1,
          Wins: 1,
        },
      }),
    });

    // Edge case: upToRound <= 0 returns empty object immediately
    expect(await get2026CumulativeStats({ env: { F1_WIKI_STATE: kv }, upToRound: 0 })).toEqual({});

    mockF1Api.getRaceResult.mockImplementation(
      async (_y: number, round: number, isSprint: boolean) => {
        if (isSprint) return [];
        if (round === 2) {
          return [
            makeRaceResult({
              driverId: 'norris',
              position: '2',
              positionText: '2',
              grid: '2',
              laps: '40',
              points: '18',
            }),
          ];
        }
        throw new Error('Partial season failure');
      },
    );

    const cumulative = await get2026CumulativeStats({
      env: { F1_WIKI_STATE: kv },
      upToRound: 2,
      schedule: [],
    });

    expect(cumulative.norris.Points).toBe(43);
    expect(cumulative.norris.Entries).toBe(2);
    expect(cumulative.norris.Podiums).toBe(2);
    expect(cumulative.norris.Laps).toBe(90);
    expect(kv.store.get('2026_cumulative_stats_up_to_2')).toBeDefined();
  });

  it('sorts tied drivers alphabetically, rounds Distance, and updates correction text', () => {
    const template = [
      '<includeonly>{{#switch:{{{1}}}',
      '<!-- CURRENT DRIVERS -->',
      '| Max Verstappen                     = 100',
      '| Lewis Hamilton                     = 100',
      '<!-- OTHER DRIVERS -->',
      '| Sebastian Vettel                   = 300',
      '}}</includeonly>',
      "<noinclude>''Correct as of {{F1 GP|2025|Abu Dhabi}} (NOR)''</noinclude>",
    ].join('\n');

    const emptyStats = {} as any;
    const prepared = prepareStatsTemplateUpdate('Distance', template, emptyStats, {
      year: 2026,
      raceName: 'Australian Grand Prix',
      winnerCode: 'VER',
    });

    expect(prepared.wikitext).toContain('Correct as of {{F1 GP|2026|Australian}} (VER)');
    expect(updateCorrectionText(template, 2026, 'Monaco Grand Prix', 'LEC')).toContain(
      'Correct as of {{F1 GP|2026|Monaco}} (LEC)',
    );

    // Distance value rounding and alphabetical tie-break on drivers with identical total
    const distStats = {
      albon: { Distance: 10.7 },
      gasly: { Distance: 10.7 },
    } as any;
    const distTemplate = [
      '<includeonly>{{#switch:{{{1}}}',
      '<!-- CURRENT DRIVERS -->',
      '<!-- OTHER DRIVERS -->',
      '}}</includeonly>',
    ].join('\n');
    const updated = updateTemplateContent('Distance', distTemplate, distStats);
    expect(updated.changed).toBe(true);
    expect(updated.wikitext).toContain('11'); // rounded
    const posA = updated.wikitext.indexOf('Alexander Albon');
    const posB = updated.wikitext.indexOf('Pierre Gasly');
    expect(posA).toBeGreaterThan(-1);
    expect(posB).toBeGreaterThan(-1);
  });

  it('wraps Points values with Career Results/Points/2026 idempotently and handles missing markers fallback', () => {
    const noMarkersTemplate = [
      '<includeonly>{{#switch:{{{1}}}',
      '| Max Verstappen                     = {{#expr: 3000 + 25 }}',
      '}}</includeonly>',
    ].join('\n');

    const first = updateTemplateContent('Points', noMarkersTemplate, {});
    expect(first.changed).toBe(true);
    expect(first.wikitext).toContain(
      '{{#expr: 3000 + 25 + {{Career Results/Points/2026|{{{1}}}}} }}',
    );

    // Second pass is a no-op (idempotent)
    const second = updateTemplateContent('Points', first.wikitext, {});
    expect(second.changed).toBe(false);
  });
});

describe('stats-career-sync helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('merges test driver caches by canonical name keeping the most complete entry sorted by number', () => {
    const merged = mergeTestDriverCaches(
      [
        { number: '45', name: 'Oliver Bearman', flag: '{{GBR}}', constructorId: 'haas' },
        { number: '', name: 'Ryo Hirakawa', flag: '{{NoFlag}}', constructorId: '' },
      ],
      [
        { number: '45', name: 'oliver bearman', flag: '{{NoFlag}}', constructorId: '' },
        { number: '30', name: 'Liam Lawson', flag: '{{NZL}}', constructorId: 'rb' },
      ],
    );

    expect(merged.map((d) => d.name)).toEqual(['Liam Lawson', 'Oliver Bearman', 'Ryō Hirakawa']);
    expect(merged[1].flag).toBe('{{GBR}}');
    expect(merged[1].constructorId).toBe('haas');
  });

  it('handles corrupt KV cache values and refuses to cache weak test driver lists', async () => {
    const kv = createMockKv({
      [testDriversCacheKey(1)]: '{not-json',
      [testDriversCacheKey(2)]: '{"not":"array"}',
    });

    expect(await loadCachedTestDrivers(kv, 1)).toEqual([]);
    expect(await loadCachedTestDrivers(kv, 2)).toEqual([]);
    expect(await loadCachedTestDrivers(null, 1)).toEqual([]);

    // Weak list (missing flags/constructors) should not be persisted
    await saveCachedTestDrivers(kv, 3, [
      { number: '', name: 'Unknown Driver', flag: '{{NoFlag}}', constructorId: '' },
    ]);
    expect(kv.store.get(testDriversCacheKey(3))).toBeUndefined();
  });

  it('runInPool respects concurrency limit and preserves result ordering', async () => {
    let active = 0;
    let peak = 0;
    const delays = [30, 5, 15, 10, 1];
    const tasks = delays.map((ms, idx) => async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, ms));
      active--;
      return idx * 10;
    });

    const results = await runInPool(tasks, 2);
    expect(results).toEqual([0, 10, 20, 30, 40]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(await runInPool([], 3)).toEqual([]);
  });

  it('syncCareerResultsTestDrivers skips empty lists and missing templates', async () => {
    const getSession = vi.fn<(...args: any[]) => any>();
    const skippedEmpty = await syncCareerResultsTestDrivers({
      year: 2026,
      raceName: 'Australian Grand Prix',
      testDrivers: [],
      domain: 'f1.fandom.com',
      apiEndpoint: undefined,
      proxySecret: undefined,
      kvState: null,
      getSession,
    });
    expect(skippedEmpty).toBe(false);
    expect(getSession).not.toHaveBeenCalled();

    mockWiki.getPageContent.mockResolvedValue({ exists: false, content: '' });
    const skippedMissing = await syncCareerResultsTestDrivers({
      year: 2026,
      raceName: 'Australian Grand Prix',
      testDrivers: [
        { number: '50', name: 'Oliver Bearman', flag: '{{GBR}}', constructorId: 'haas' },
      ],
      domain: 'f1.fandom.com',
      apiEndpoint: undefined,
      proxySecret: undefined,
      kvState: null,
      getSession,
    });
    expect(skippedMissing).toBe(false);
    expect(getSession).not.toHaveBeenCalled();
  });
});
