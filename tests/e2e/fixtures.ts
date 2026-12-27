import { Page, Route, expect } from '@playwright/test';

export interface MockRace {
  round: string;
  raceName: string;
  date: string;
  time?: string;
  Circuit: {
    Location: {
      locality: string;
      country: string;
    };
  };
}

export const MOCK_SCHEDULE_2026: MockRace[] = [
  {
    round: '1',
    raceName: 'Australian Grand Prix',
    date: '2026-03-08',
    time: '04:00:00Z',
    Circuit: { Location: { locality: 'Melbourne', country: 'Australia' } },
  },
  {
    round: '3',
    raceName: 'Japanese Grand Prix',
    date: '2026-03-29',
    time: '05:00:00Z',
    Circuit: { Location: { locality: 'Suzuka', country: 'Japan' } },
  },
  {
    round: '4',
    raceName: 'Miami Grand Prix',
    date: '2026-05-03',
    time: '20:00:00Z',
    Circuit: { Location: { locality: 'Miami', country: 'USA' } },
  },
  {
    round: '19',
    raceName: 'São Paulo Grand Prix',
    date: '2026-11-08',
    time: '17:00:00Z',
    Circuit: { Location: { locality: 'São Paulo', country: 'Brazil' } },
  },
  {
    round: '22',
    raceName: 'Abu Dhabi Grand Prix',
    date: '2099-12-06',
    time: '13:00:00Z',
    Circuit: { Location: { locality: 'Abu Dhabi', country: 'UAE' } },
  },
];

export const MOCK_SCHEDULE_2025: MockRace[] = [
  {
    round: '1',
    raceName: 'Australian Grand Prix',
    date: '2025-03-16',
    time: '04:00:00Z',
    Circuit: { Location: { locality: 'Melbourne', country: 'Australia' } },
  },
];

export const MOCK_RACE_DATA = {
  drivers: [
    { driverId: 'max_verstappen', givenName: 'Max', familyName: 'Verstappen' },
    { driverId: 'norris', givenName: 'Lando', familyName: 'Norris' },
  ],
  wikitexts: {
    grid: '{| class="wikitable"\n|-\n! Pos !! Driver\n|-\n| 1 || Max Verstappen\n|}',
    qualifying: '{| class="wikitable"\n|-\n! Pos !! Q3\n|-\n| 1 || 1:15.500\n|}',
    sprint: '{| class="wikitable"\n|-\n! Pos !! Sprint\n|-\n| 1 || Max Verstappen\n|}',
    race: '{| class="wikitable"\n|-\n! Pos !! Pts\n|-\n| 1 || 25\n|}',
    standings: '{| class="wikitable"\n|-\n! Driver !! Pts\n|-\n| Max Verstappen || 25\n|}',
  },
};

export interface MockApiOptions {
  schedule?: Record<string, MockRace[]>;
  scheduleStatus?: number;
  wikiStatus?: { exists: boolean } | 'error';
  wikiContent?: { exists: boolean; content: string } | { error: string; status: number };
  wikiLogin?: { success: boolean; error?: string; status?: number };
  raceData?: typeof MOCK_RACE_DATA;
  scrapePractice?: (body: any) => { status?: number; json: unknown };
  blankGp?: { wikitext: string } | { error: string; status: number };
  publish?: (body: any) => { status?: number; json: unknown };
  statsPreview?: (url: URL) => { status?: number; json: unknown };
  publishStats?: (body: any) => { status?: number; json: unknown };
}

export async function mockExternalResources(page: Page): Promise<void> {
  await page.route('https://fonts.googleapis.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/css', body: '' }),
  );
  await page.route('https://fonts.gstatic.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'font/woff2', body: '' }),
  );
  await page.route('https://challenges.cloudflare.com/turnstile/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: `
        window.turnstile = {
          getResponse: function() { return 'mock-turnstile-token'; },
          reset: function() {}
        };
      `,
    }),
  );
}

export async function mockDashboardApis(page: Page, options: MockApiOptions = {}): Promise<void> {
  await mockExternalResources(page);

  await page.route('**/api/schedule**', async (route: Route) => {
    if (options.scheduleStatus && options.scheduleStatus >= 400) {
      await route.fulfill({
        status: options.scheduleStatus,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Schedule unavailable' }),
      });
      return;
    }
    const url = new URL(route.request().url());
    const year = url.searchParams.get('year') || '2026';
    const map = options.schedule ?? {
      '2026': MOCK_SCHEDULE_2026,
      '2025': MOCK_SCHEDULE_2025,
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ schedule: map[year] ?? [] }),
    });
  });

  await page.route('**/api/wiki-status', async (route: Route) => {
    if (options.wikiStatus === 'error') {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'fail' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(options.wikiStatus ?? { exists: true }),
    });
  });

  await page.route('**/api/wiki-content', async (route: Route) => {
    const wc = options.wikiContent ?? { exists: true, content: '== Existing Content ==\nHello' };
    if ('error' in wc) {
      await route.fulfill({
        status: wc.status,
        contentType: 'application/json',
        body: JSON.stringify({ error: wc.error }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(wc) });
  });

  await page.route('**/api/wiki-login-test', async (route: Route) => {
    const login = options.wikiLogin ?? { success: true };
    await route.fulfill({
      status: login.status ?? (login.success ? 200 : 401),
      contentType: 'application/json',
      body: JSON.stringify({ success: login.success, error: login.error }),
    });
  });

  await page.route('**/api/race-data**', async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(options.raceData ?? MOCK_RACE_DATA),
    });
  });

  await page.route('**/api/scrape-practice', async (route: Route) => {
    const body = route.request().postDataJSON();
    if (options.scrapePractice) {
      const res = options.scrapePractice(body);
      await route.fulfill({
        status: res.status ?? 200,
        contentType: 'application/json',
        body: JSON.stringify(res.json),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        wikitext: body?.fallbackOnly ? 'DNP FALLBACK TABLE' : 'PRACTICE TABLE WIKITEXT',
        fp1: null,
        fp2: null,
        fp3: null,
      }),
    });
  });

  await page.route('**/api/generate-blank-gp**', async (route: Route) => {
    const blank = options.blankGp ?? { wikitext: '{{Infobox Race\n|Name = 2026 Grand Prix\n}}' };
    if ('error' in blank) {
      await route.fulfill({
        status: blank.status,
        contentType: 'application/json',
        body: JSON.stringify({ error: blank.error }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(blank),
    });
  });

  await page.route('**/api/publish', async (route: Route) => {
    const body = route.request().postDataJSON();
    if (options.publish) {
      const res = options.publish(body);
      await route.fulfill({
        status: res.status ?? 200,
        contentType: 'application/json',
        body: JSON.stringify(res.json),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true }),
    });
  });

  await page.route('**/api/stats-preview**', async (route: Route) => {
    const url = new URL(route.request().url());
    if (options.statsPreview) {
      const res = options.statsPreview(url);
      await route.fulfill({
        status: res.status ?? 200,
        contentType: 'application/json',
        body: JSON.stringify(res.json),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        round: Number(url.searchParams.get('round') || 1),
        verification: {
          success: true,
          mismatches: [],
          statsF1Results: [
            { driverId: 'max_verstappen', position: '1', points: 25, status: 'Finished' },
          ],
          jolpiResults: [
            { driverId: 'max_verstappen', driverName: 'Max VERSTAPPEN', position: '1', points: 25 },
          ],
        },
        previewResults: [
          {
            template: 'Wins',
            exists: true,
            changed: true,
            updates: [{ driver: 'Max Verstappen', oldValue: '63', newValue: '64' }],
            wikitext: '{{#switch:{{{1}}}|Max Verstappen=64}}',
          },
          {
            template: 'Poles',
            exists: true,
            changed: false,
            updates: [],
            wikitext: '{{#switch:{{{1}}}|Max Verstappen=40}}',
          },
          {
            template: 'SprintWins',
            exists: false,
            changed: false,
            updates: [],
            wikitext: '',
          },
        ],
      }),
    });
  });

  await page.route('**/api/publish-stats', async (route: Route) => {
    const body = route.request().postDataJSON();
    if (options.publishStats) {
      const res = options.publishStats(body);
      await route.fulfill({
        status: res.status ?? 200,
        contentType: 'application/json',
        body: JSON.stringify(res.json),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        publishResults: [
          { template: 'Wins', status: 'Updated' },
          { template: 'Poles', status: 'No changes' },
          { template: 'Entries', status: 'Not found' },
        ],
      }),
    });
  });
}

export async function expectConsoleLog(page: Page, substring: string): Promise<void> {
  await expect(page.locator('#console')).toContainText(substring);
}

export async function fillBotCredentials(
  page: Page,
  creds: {
    domain?: string;
    username?: string;
    password?: string;
    sandbox?: string;
    ownerToken?: string;
  } = {},
): Promise<void> {
  if (creds.domain !== undefined) await page.locator('#wiki-domain').fill(creds.domain);
  await page.locator('#bot-username').fill(creds.username ?? 'TestBot@Automator');
  await page.locator('#bot-password').fill(creds.password ?? 's3cr3t-bot-pw');
  if (creds.sandbox !== undefined) await page.locator('#sandbox-page').fill(creds.sandbox);
  if (creds.ownerToken !== undefined) await page.locator('#owner-token').fill(creds.ownerToken);
}
