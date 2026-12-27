import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { F1ApiContext, ScheduleRace } from '../../src/f1-api';
import {
  careerStandingsRoundKey,
  gpCareerTemplateKey,
  gpPageSectionKey,
  GP_PAGE_SECTIONS,
  sprintCareerTemplateKey,
  statsTemplateKey,
  BASE_STATS_TEMPLATES,
  CONDITIONAL_STATS_TEMPLATES,
  SPRINT_STATS_TEMPLATES,
  careerStintReprocessKey,
  sprintCareerFormatReprocessKey,
} from '../../src/sync-kv';
import { pendingWikiEditKey, PENDING_WIKI_EDIT_INDEX_KEY } from '../../src/kv-ops';

const mockF1Api = vi.hoisted(() => ({
  fetchRoundJolpicaData: vi.fn<(...args: any[]) => any>(),
  getSchedule: vi.fn<(...args: any[]) => any>(),
  invalidateSeasonStandingsCache: vi.fn<(...args: any[]) => any>(),
  setActiveSeasonSchedule: vi.fn<(...args: any[]) => any>(),
}));

const mockWiki = vi.hoisted(() => ({
  editPage: vi.fn<(...args: any[]) => any>(),
  editPageWithRetry: vi.fn<(...args: any[]) => any>(),
  getPageContent: vi.fn<(...args: any[]) => any>(),
  loginToWiki: vi.fn<(...args: any[]) => any>(),
}));

const mockDailySummary = vi.hoisted(() => ({
  checkAndSendDailySummary: vi.fn<(...args: any[]) => any>(),
}));

const mockLatestData = vi.hoisted(() => ({
  syncLatestDataTemplate: vi.fn<(...args: any[]) => any>(),
  syncLatestNewsEvents: vi.fn<(...args: any[]) => any>(),
  getRaceStartDate: vi.fn<(race: any) => any>((race: any) => race.FirstPractice?.date ?? race.date),
  getRaceTimes: vi.fn<(race: any) => { startTime: Date; endTime: Date }>((race: any) => {
    const start = new Date(
      `${race.FirstPractice?.date ?? race.date}T${race.FirstPractice?.time ?? '00:00:00Z'}`,
    );
    const end = new Date(
      new Date(`${race.date}T${race.time ?? '12:00:00Z'}`).getTime() + 6 * 60 * 60 * 1000,
    );
    return { startTime: start, endTime: end };
  }),
}));

const mockStatsCareer = vi.hoisted(() => ({
  syncCareerStandingsTemplates: vi.fn<(...args: any[]) => any>(),
  syncStatsTemplates: vi.fn<(...args: any[]) => any>(),
}));

const mockCronGpPage = vi.hoisted(() => ({
  syncGpPageForRound: vi.fn<(...args: any[]) => any>(),
}));

vi.mock('../../src/f1-api', () => mockF1Api);
vi.mock('../../src/wiki', () => mockWiki);
vi.mock('../../src/daily-summary', () => mockDailySummary);
vi.mock('../../src/latest-data-sync', () => ({
  ACTIVE_SEASON: 2026,
  ...mockLatestData,
}));
vi.mock('../../src/stats-career-sync', () => mockStatsCareer);
vi.mock('../../src/cron-gp-page', () => mockCronGpPage);

import { executeScheduledSync, flushPendingWikiEdits } from '../../src/cron-round-sync';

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

function createApiCtx(latestConcludedRound = 1): F1ApiContext {
  return {
    apiCallCount: 0,
    latestConcludedRound,
  } as unknown as F1ApiContext;
}

function makeRace(overrides: Partial<ScheduleRace> = {}): ScheduleRace {
  return {
    season: '2026',
    round: '1',
    raceName: 'Australian Grand Prix',
    Circuit: {
      circuitId: 'albert_park',
      circuitName: 'Albert Park Grand Prix Circuit',
      Location: { lat: '-37.8', long: '144.9', locality: 'Melbourne', country: 'Australia' },
    },
    date: '2026-03-15',
    time: '04:00:00Z',
    FirstPractice: { date: '2026-03-13', time: '01:30:00Z' },
    SecondPractice: { date: '2026-03-13', time: '05:00:00Z' },
    ThirdPractice: { date: '2026-03-14', time: '01:30:00Z' },
    Qualifying: { date: '2026-03-14', time: '05:00:00Z' },
    ...overrides,
  } as ScheduleRace;
}

function makeEmptyRoundData(overrides: Record<string, any> = {}) {
  return {
    qualiResults: [],
    gpResults: [],
    sprintResults: [],
    sprintQualiResults: [],
    drivers: [],
    currentDrivers: [],
    prevDrivers: null,
    currentConstructors: [],
    prevConstructors: null,
    ...overrides,
  };
}

function markRoundFullySynced(
  kv: ReturnType<typeof createMockKv>,
  round: number,
  hasSprint = false,
  isStandingsOwner = false,
) {
  kv.store.set(careerStintReprocessKey(), 'done');
  kv.store.set(sprintCareerFormatReprocessKey(), 'done');
  kv.store.set(gpCareerTemplateKey(round), 'true');
  if (hasSprint) {
    kv.store.set(sprintCareerTemplateKey(round), 'true');
  }
  for (const section of GP_PAGE_SECTIONS) {
    kv.store.set(gpPageSectionKey(round, section), 'true');
  }
  for (const tpl of BASE_STATS_TEMPLATES) {
    kv.store.set(statsTemplateKey(round, tpl), 'true');
  }
  for (const tpl of CONDITIONAL_STATS_TEMPLATES) {
    kv.store.set(statsTemplateKey(round, tpl), 'true');
  }
  if (hasSprint) {
    for (const tpl of SPRINT_STATS_TEMPLATES) {
      kv.store.set(statsTemplateKey(round, tpl), 'true');
    }
  }
  if (isStandingsOwner) {
    kv.store.set(careerStandingsRoundKey(), String(round));
  }
}

function makeEnv(kv: ReturnType<typeof createMockKv>, extra: Record<string, any> = {}) {
  return {
    F1_WIKI_STATE: kv,
    WIKI_BOT_USERNAME: 'TestBot',
    WIKI_BOT_PASSWORD: 'secret',
    DEFAULT_WIKI_DOMAIN: 'f1.fandom.com',
    STATS_SYNC: 'TRUE',
    ...extra,
  };
}

describe('cron-round-sync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-25T10:15:00Z')); // 10 days after race (outside 7d content & 48h quali repair windows)

    mockF1Api.fetchRoundJolpicaData.mockResolvedValue(makeEmptyRoundData());
    mockF1Api.getSchedule.mockResolvedValue([makeRace()]);
    mockF1Api.invalidateSeasonStandingsCache.mockResolvedValue(undefined);
    mockF1Api.setActiveSeasonSchedule.mockReturnValue(undefined);

    mockWiki.loginToWiki.mockResolvedValue({ cookies: 'session=ok' });
    mockWiki.getPageContent.mockResolvedValue({ exists: false, content: '' });
    mockWiki.editPage.mockResolvedValue(undefined);
    mockWiki.editPageWithRetry.mockResolvedValue('published');

    mockDailySummary.checkAndSendDailySummary.mockResolvedValue(undefined);
    mockLatestData.syncLatestDataTemplate.mockResolvedValue(undefined);
    mockLatestData.syncLatestNewsEvents.mockResolvedValue(undefined);
    mockStatsCareer.syncCareerStandingsTemplates.mockResolvedValue(undefined);
    mockStatsCareer.syncStatsTemplates.mockResolvedValue(undefined);
    mockCronGpPage.syncGpPageForRound.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('skips Jolpica fetches and edits when a round is fully synced in KV (idempotency)', async () => {
    const kv = createMockKv();
    markRoundFullySynced(kv, 1, false, true);
    kv.store.set(statsTemplateKey(1, 'Championships'), 'true');
    mockF1Api.getSchedule.mockResolvedValue([makeRace()]);

    await executeScheduledSync(makeEnv(kv), createApiCtx(1), '0 * * * *');

    expect(mockF1Api.fetchRoundJolpicaData).not.toHaveBeenCalled();
    expect(mockWiki.editPage).not.toHaveBeenCalled();
    expect(mockStatsCareer.syncStatsTemplates).not.toHaveBeenCalled();
    expect(mockCronGpPage.syncGpPageForRound).not.toHaveBeenCalled();
  });

  it('isolates partial failures so a failing GP page sync or daily summary does not corrupt other KV markers', async () => {
    const kv = createMockKv({
      [careerStintReprocessKey()]: 'done',
      [sprintCareerFormatReprocessKey()]: 'done',
    });
    const round1 = makeRace();
    mockF1Api.getSchedule.mockResolvedValue([round1]);
    mockF1Api.fetchRoundJolpicaData.mockResolvedValue(
      makeEmptyRoundData({
        gpResults: [
          {
            number: '1',
            position: '1',
            positionText: '1',
            points: '25',
            laps: '58',
            grid: '1',
            status: 'Finished',
            driver: {
              driverId: 'max_verstappen',
              code: 'VER',
              givenName: 'Max',
              familyName: 'Verstappen',
              nationality: 'Dutch',
              permanentNumber: '1',
              url: '',
              dateOfBirth: '',
            },
            constructor: {
              constructorId: 'red_bull',
              name: 'Red Bull',
              nationality: 'Austrian',
              url: '',
            },
          },
        ],
      }),
    );
    mockDailySummary.checkAndSendDailySummary.mockRejectedValue(new Error('Resend 503'));
    mockCronGpPage.syncGpPageForRound.mockRejectedValue(new Error('Wiki timeout'));
    mockLatestData.syncLatestNewsEvents.mockRejectedValue(new Error('News edit failed'));

    await executeScheduledSync(
      makeEnv(kv, { RESEND_API_KEY: 're_test_key' }),
      createApiCtx(1),
      '0 * * * *',
    );

    // Career template KV marker was still written despite daily summary, news, and GP page failures
    expect(kv.store.get(gpCareerTemplateKey(1))).toBe('true');
    // GP page section flags were NOT falsely marked synced
    expect(kv.store.get(gpPageSectionKey(1, 'race_results'))).toBeUndefined();
    // Stats sync still ran
    expect(mockStatsCareer.syncStatsTemplates).toHaveBeenCalledTimes(1);
    // Latest Data sync still ran after news sync threw
    expect(mockLatestData.syncLatestDataTemplate).toHaveBeenCalledTimes(1);
    expect(mockF1Api.setActiveSeasonSchedule).toHaveBeenCalled();
  });

  it('skips high-frequency cron runs at UTC minute 0 and outside active race weekends', async () => {
    const kv = createMockKv();
    const round1 = makeRace();
    mockF1Api.getSchedule.mockResolvedValue([round1]);

    // At UTC minute 0 -> exits before even fetching schedule
    vi.setSystemTime(new Date('2026-03-14T06:00:00Z'));
    await executeScheduledSync(makeEnv(kv), createApiCtx(0), '*/21 * * * *');
    expect(mockF1Api.getSchedule).not.toHaveBeenCalled();

    // Outside active weekend (10 days after race) -> exits after schedule check
    vi.setSystemTime(new Date('2026-03-25T10:21:00Z'));
    await executeScheduledSync(makeEnv(kv), createApiCtx(1), '*/21 * * * *');
    expect(mockF1Api.getSchedule).toHaveBeenCalledTimes(1);
    expect(mockDailySummary.checkAndSendDailySummary).not.toHaveBeenCalled();
    expect(mockF1Api.fetchRoundJolpicaData).not.toHaveBeenCalled();
  });

  it('runs high-frequency cron during an active race weekend without sending daily summary or news', async () => {
    const kv = createMockKv({
      [careerStintReprocessKey()]: 'done',
      [sprintCareerFormatReprocessKey()]: 'done',
    });
    mockF1Api.getSchedule.mockResolvedValue([makeRace()]);

    // Saturday during Australian GP weekend, minute 21
    vi.setSystemTime(new Date('2026-03-14T06:21:00Z'));
    await executeScheduledSync(
      makeEnv(kv, { RESEND_API_KEY: 're_test_key' }),
      createApiCtx(0),
      '*/21 * * * *',
    );

    expect(mockDailySummary.checkAndSendDailySummary).not.toHaveBeenCalled();
    expect(mockLatestData.syncLatestNewsEvents).not.toHaveBeenCalled();
    expect(mockLatestData.syncLatestDataTemplate).toHaveBeenCalledTimes(1);
    expect(mockCronGpPage.syncGpPageForRound).toHaveBeenCalledTimes(1);
  });

  it('does not treat a race as concluded until 2 hours after start time', async () => {
    const kv = createMockKv({
      [careerStintReprocessKey()]: 'done',
      [sprintCareerFormatReprocessKey()]: 'done',
    });
    const round1 = makeRace({ date: '2026-03-15', time: '04:00:00Z' });
    mockF1Api.getSchedule.mockResolvedValue([round1]);
    mockF1Api.fetchRoundJolpicaData.mockResolvedValue(
      makeEmptyRoundData({
        gpResults: [
          {
            number: '1',
            position: '1',
            positionText: '1',
            points: '25',
            laps: '58',
            grid: '1',
            status: 'Finished',
            driver: {
              driverId: 'max_verstappen',
              code: 'VER',
              givenName: 'Max',
              familyName: 'Verstappen',
              nationality: 'Dutch',
              permanentNumber: '1',
              url: '',
              dateOfBirth: '',
            },
            constructor: {
              constructorId: 'red_bull',
              name: 'Red Bull',
              nationality: 'Austrian',
              url: '',
            },
          },
        ],
      }),
    );

    // 1h59m after race start -> NOT concluded yet
    vi.setSystemTime(new Date('2026-03-15T05:59:00Z'));
    await executeScheduledSync(makeEnv(kv), createApiCtx(0), '0 * * * *');
    expect(mockStatsCareer.syncStatsTemplates).not.toHaveBeenCalled();
    expect(kv.store.get(gpCareerTemplateKey(1))).toBeUndefined();

    // Exactly 2h after race start -> concluded!
    vi.setSystemTime(new Date('2026-03-15T06:00:00Z'));
    await executeScheduledSync(makeEnv(kv), createApiCtx(1), '0 * * * *');
    expect(mockStatsCareer.syncStatsTemplates).toHaveBeenCalledTimes(1);
    expect(kv.store.get(gpCareerTemplateKey(1))).toBe('true');
  });

  it('skips execution completely when bot credentials are missing', async () => {
    const kv = createMockKv();
    await executeScheduledSync({ F1_WIKI_STATE: kv }, createApiCtx(0), '0 * * * *');
    expect(mockF1Api.getSchedule).not.toHaveBeenCalled();
  });

  describe('flushPendingWikiEdits', () => {
    it('marks sync keys and clears pending edit only when replay succeeds, leaving failed edits intact', async () => {
      const okTitle = 'Template:Ok';
      const failTitle = 'Template:Fail';
      const kv = createMockKv({
        [PENDING_WIKI_EDIT_INDEX_KEY]: JSON.stringify([failTitle, okTitle]),
        [pendingWikiEditKey(failTitle)]: JSON.stringify({
          title: failTitle,
          text: 'fail text',
          summary: 'retry fail',
          domain: 'f1.fandom.com',
          gpRound: 1,
          gpSections: ['race_results'],
          syncKeys: ['custom_fail_key'],
        }),
        [pendingWikiEditKey(okTitle)]: JSON.stringify({
          title: okTitle,
          text: 'ok text',
          summary: 'retry ok',
          domain: 'f1.fandom.com',
          gpRound: 2,
          gpSections: ['qualifying'],
          syncKeys: ['custom_ok_key'],
        }),
      });

      mockWiki.editPageWithRetry
        .mockRejectedValueOnce(new Error('503 Service Unavailable'))
        .mockResolvedValueOnce('published');

      await flushPendingWikiEdits({ F1_WIKI_STATE: kv }, 'f1.fandom.com', undefined, async () => ({
        cookies: 'session=ok',
      }));

      // Failed edit did NOT write any sync flags and remained queued
      expect(kv.store.get(gpPageSectionKey(1, 'race_results'))).toBeUndefined();
      expect(kv.store.get('custom_fail_key')).toBeUndefined();
      expect(kv.store.get(pendingWikiEditKey(failTitle))).toBeDefined();

      // Successful edit DID mark section & custom sync flags and was cleared
      expect(kv.store.get(gpPageSectionKey(2, 'qualifying'))).toBe('true');
      expect(kv.store.get('custom_ok_key')).toBe('true');
      expect(kv.store.get(pendingWikiEditKey(okTitle))).toBeUndefined();
    });
  });
});
