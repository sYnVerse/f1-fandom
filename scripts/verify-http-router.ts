/**
 * Integration-style unit tests for the Cloudflare Worker HTTP router (src/index.ts).
 * Uses mocked globalThis.fetch and an in-memory KV store so no network calls occur.
 * Run: tsx scripts/verify-http-router.ts
 */
import worker from '../src/index';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

function createMemoryKv() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts?: { prefix?: string }) {
      const keys = Array.from(store.keys())
        .filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

function jsonReq(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const SAMPLE_SCHEDULE_JSON = {
  MRData: {
    RaceTable: {
      Races: [
        {
          season: '2026',
          round: '1',
          raceName: 'Australian Grand Prix',
          date: '2026-03-08',
          time: '04:00:00Z',
          Circuit: {
            circuitId: 'albert_park',
            circuitName: 'Albert Park Grand Prix Circuit',
            Location: { locality: 'Melbourne', country: 'Australia' },
          },
          FirstPractice: { date: '2026-03-06', time: '01:30:00Z' },
          SecondPractice: { date: '2026-03-06', time: '05:00:00Z' },
          ThirdPractice: { date: '2026-03-07', time: '01:30:00Z' },
          Qualifying: { date: '2026-03-07', time: '05:00:00Z' },
        },
      ],
    },
  },
};

const SAMPLE_DRIVERS_JSON = {
  MRData: {
    DriverTable: {
      Drivers: [
        {
          driverId: 'max_verstappen',
          permanentNumber: '1',
          code: 'VER',
          givenName: 'Max',
          familyName: 'Verstappen',
          nationality: 'Dutch',
        },
        {
          driverId: 'norris',
          permanentNumber: '4',
          code: 'NOR',
          givenName: 'Lando',
          familyName: 'Norris',
          nationality: 'British',
        },
      ],
    },
  },
};

const SAMPLE_RACE_RESULTS_JSON = {
  MRData: {
    RaceTable: {
      Races: [
        {
          round: '1',
          raceName: 'Australian Grand Prix',
          Results: [
            {
              number: '1',
              position: '1',
              positionText: '1',
              points: '25',
              grid: '1',
              laps: '58',
              status: 'Finished',
              Time: { time: '1:30:00.000' },
              Driver: SAMPLE_DRIVERS_JSON.MRData.DriverTable.Drivers[0],
              Constructor: { constructorId: 'red_bull', name: 'Red Bull' },
              FastestLap: { rank: '1', lap: '42', Time: { time: '1:20.000' } },
            },
            {
              number: '4',
              position: '2',
              positionText: '2',
              points: '18',
              grid: '2',
              laps: '58',
              status: 'Finished',
              Time: { time: '+1.234' },
              Driver: SAMPLE_DRIVERS_JSON.MRData.DriverTable.Drivers[1],
              Constructor: { constructorId: 'mclaren', name: 'McLaren' },
            },
          ],
        },
      ],
    },
  },
};

const SAMPLE_QUALI_JSON = {
  MRData: {
    RaceTable: {
      Races: [
        {
          round: '1',
          raceName: 'Australian Grand Prix',
          QualifyingResults: [
            {
              number: '1',
              position: '1',
              Q1: '1:16.500',
              Q2: '1:16.000',
              Q3: '1:15.500',
              Driver: SAMPLE_DRIVERS_JSON.MRData.DriverTable.Drivers[0],
              Constructor: { constructorId: 'red_bull', name: 'Red Bull' },
            },
            {
              number: '4',
              position: '2',
              Q1: '1:16.600',
              Q2: '1:16.100',
              Q3: '1:15.600',
              Driver: SAMPLE_DRIVERS_JSON.MRData.DriverTable.Drivers[1],
              Constructor: { constructorId: 'mclaren', name: 'McLaren' },
            },
          ],
        },
      ],
    },
  },
};

const SAMPLE_DRIVER_STANDINGS_JSON = {
  MRData: {
    StandingsTable: {
      StandingsLists: [
        {
          round: '1',
          DriverStandings: [
            {
              position: '1',
              positionText: '1',
              points: '25',
              wins: '1',
              Driver: SAMPLE_DRIVERS_JSON.MRData.DriverTable.Drivers[0],
              Constructors: [{ constructorId: 'red_bull', name: 'Red Bull' }],
            },
          ],
        },
      ],
    },
  },
};

const SAMPLE_CONSTRUCTOR_STANDINGS_JSON = {
  MRData: {
    StandingsTable: {
      StandingsLists: [
        {
          round: '1',
          ConstructorStandings: [
            {
              position: '1',
              positionText: '1',
              points: '25',
              wins: '1',
              Constructor: { constructorId: 'red_bull', name: 'Red Bull' },
            },
          ],
        },
      ],
    },
  },
};

function makeMockFetch(
  options: {
    wikiExists?: boolean;
    wikiContent?: string;
    wikiLoginOk?: boolean;
    turnstileOk?: boolean;
    emptySchedule?: boolean;
    statsF1Ok?: boolean;
    editedPages?: Array<{ title: string; text: string; summary: string }>;
  } = {},
) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsedUrl = new URL(url);
    const host = parsedUrl.hostname.toLowerCase();
    const pathname = parsedUrl.pathname;

    // Turnstile siteverify
    if (host === 'challenges.cloudflare.com' && pathname.startsWith('/turnstile/')) {
      return new Response(JSON.stringify({ success: options.turnstileOk !== false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Jolpica API
    if (host === 'api.jolpi.ca' && pathname.startsWith('/ergast/f1/')) {
      if (pathname.endsWith('/2026.json') && parsedUrl.searchParams.get('limit') === '1000') {
        return new Response(
          JSON.stringify(
            options.emptySchedule ? { MRData: { RaceTable: { Races: [] } } } : SAMPLE_SCHEDULE_JSON,
          ),
          { status: 200 },
        );
      }
      if (pathname.endsWith('/results.json')) {
        return new Response(JSON.stringify(SAMPLE_RACE_RESULTS_JSON), { status: 200 });
      }
      if (pathname.endsWith('/qualifying.json')) {
        return new Response(JSON.stringify(SAMPLE_QUALI_JSON), { status: 200 });
      }
      if (pathname.endsWith('/sprint.json')) {
        return new Response(JSON.stringify({ MRData: { RaceTable: { Races: [] } } }), {
          status: 200,
        });
      }
      if (pathname.endsWith('/driverStandings.json')) {
        return new Response(JSON.stringify(SAMPLE_DRIVER_STANDINGS_JSON), { status: 200 });
      }
      if (pathname.endsWith('/constructorStandings.json')) {
        return new Response(JSON.stringify(SAMPLE_CONSTRUCTOR_STANDINGS_JSON), { status: 200 });
      }
      if (pathname.endsWith('/drivers.json')) {
        return new Response(JSON.stringify(SAMPLE_DRIVERS_JSON), { status: 200 });
      }
      if (pathname.endsWith('/laps.json')) {
        return new Response(JSON.stringify({ MRData: { RaceTable: { Races: [] } } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ MRData: { RaceTable: { Races: [] } } }), {
        status: 200,
      });
    }

    // StatsF1
    if (host === 'www.statsf1.com' || host === 'statsf1.com') {
      if (options.statsF1Ok === false) {
        return new Response('Error', { status: 503 });
      }
      return new Response(
        `<table id="GV_Stats"><tr><td>1</td><td>1</td><td>Max VERSTAPPEN</td><td>Red Bull</td><td>P</td><td>58</td><td>1:30:00</td><td>25</td></tr><tr><td>2</td><td>4</td><td>Lando NORRIS</td><td>McLaren</td><td>P</td><td>58</td><td>+1.234</td><td>18</td></tr></table>`,
        { status: 200 },
      );
    }

    // F1.com official race name
    if (host === 'www.formula1.com' || host === 'formula1.com') {
      return new Response('<html><title>2026 Australian Grand Prix</title></html>', {
        status: 200,
      });
    }

    // MediaWiki API
    if (host === 'f1.fandom.com' && pathname === '/api.php') {
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const params = new URLSearchParams(bodyStr);

      if (
        parsedUrl.searchParams.get('meta') === 'tokens' &&
        parsedUrl.searchParams.get('type') === 'login'
      ) {
        return new Response(JSON.stringify({ query: { tokens: { logintoken: 'tok-login' } } }), {
          status: 200,
          headers: { 'set-cookie': 'session=abc; Path=/' },
        });
      }
      if (
        parsedUrl.searchParams.get('meta') === 'tokens' &&
        parsedUrl.searchParams.get('type') === 'csrf'
      ) {
        return new Response(JSON.stringify({ query: { tokens: { csrftoken: 'tok-csrf' } } }), {
          status: 200,
        });
      }
      if (parsedUrl.searchParams.get('action') === 'query' || params.get('action') === 'query') {
        // Page content query
        const exists = options.wikiExists !== false;
        const pageObj = exists
          ? {
              pageid: 100,
              title: 'MockPage',
              revisions: [{ '*': options.wikiContent ?? '==Standings==\nOld text' }],
            }
          : { missing: '' };
        return new Response(
          JSON.stringify({ query: { pages: { [exists ? '100' : '-1']: pageObj } } }),
          { status: 200 },
        );
      }

      if (params.get('action') === 'login') {
        if (options.wikiLoginOk === false) {
          return new Response(
            JSON.stringify({ login: { result: 'Failed', reason: 'Bad password' } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ login: { result: 'Success' } }), {
          status: 200,
          headers: { 'set-cookie': 'wiki_session=xyz; Path=/' },
        });
      }

      if (params.get('action') === 'edit') {
        options.editedPages?.push({
          title: params.get('title') || '',
          text: params.get('text') || '',
          summary: params.get('summary') || '',
        });
        return new Response(JSON.stringify({ edit: { result: 'Success' } }), { status: 200 });
      }
    }

    return new Response('Unhandled mock URL: ' + url, { status: 500 });
  };
}

async function testCoreRoutes(baseEnv: Record<string, any>): Promise<void> {
  // 1. OPTIONS CORS preflight
  {
    const res = await worker.fetch(
      new Request('http://localhost/api/schedule', { method: 'OPTIONS' }),
      baseEnv,
      {},
    );
    assert(res.status === 204, `OPTIONS expected 204, got ${res.status}`);
    assert(res.headers.get('Access-Control-Allow-Origin') === '*', 'CORS origin header');
    console.log('PASS: OPTIONS preflight');
  }

  // 2. GET / and /index.html inject site key
  {
    const res = await worker.fetch(new Request('http://localhost/'), baseEnv, {});
    assert(res.status === 200, 'GET / status 200');
    assert((res.headers.get('Content-Type') || '').includes('text/html'), 'HTML content type');
    const html = await res.text();
    assert(html.includes('data-sitekey="test-site-key-123"'), 'site key injected');
    assert(!html.includes('__TURNSTILE_SITE_KEY__'), 'placeholder replaced');

    const res2 = await worker.fetch(new Request('http://localhost/index.html'), baseEnv, {});
    assert(res2.status === 200, 'GET /index.html status 200');
    console.log('PASS: GET / and /index.html');
  }

  // 3. Unknown route -> 404
  {
    const res = await worker.fetch(new Request('http://localhost/api/does-not-exist'), baseEnv, {});
    assert(res.status === 404, `expected 404, got ${res.status}`);
    console.log('PASS: 404 handler');
  }
}

async function testReadDataRoutes(baseEnv: Record<string, any>): Promise<void> {
  // 4. /api/schedule
  {
    globalThis.fetch = makeMockFetch() as any;
    const bad = await worker.fetch(new Request('http://localhost/api/schedule'), baseEnv, {});
    assert(bad.status === 400, 'missing year -> 400');

    const ok = await worker.fetch(
      new Request('http://localhost/api/schedule?year=2026'),
      baseEnv,
      {},
    );
    assert(ok.status === 200, `schedule expected 200, got ${ok.status}`);
    const data = (await ok.json()) as any;
    assert(Array.isArray(data.schedule) && data.schedule.length === 1, 'schedule returned 1 race');
    console.log('PASS: GET /api/schedule');
  }

  // 5. /api/generate-blank-gp
  {
    globalThis.fetch = makeMockFetch() as any;
    const bad = await worker.fetch(
      new Request('http://localhost/api/generate-blank-gp?year=2026'),
      baseEnv,
      {},
    );
    assert(bad.status === 400, 'missing round -> 400');

    const notFound = await worker.fetch(
      new Request('http://localhost/api/generate-blank-gp?year=2026&round=99'),
      baseEnv,
      {},
    );
    assert(notFound.status === 404, 'unknown round -> 404');

    const ok = await worker.fetch(
      new Request('http://localhost/api/generate-blank-gp?year=2026&round=1'),
      baseEnv,
      {},
    );
    assert(ok.status === 200, `generate-blank-gp expected 200, got ${ok.status}`);
    const data = (await ok.json()) as any;
    assert(
      typeof data.wikitext === 'string' && data.wikitext.includes('Infobox'),
      'generated blank GP wikitext',
    );
    console.log('PASS: GET /api/generate-blank-gp');
  }

  // 6. /api/race-data
  {
    globalThis.fetch = makeMockFetch() as any;
    const bad = await worker.fetch(
      new Request('http://localhost/api/race-data?year=2026'),
      baseEnv,
      {},
    );
    assert(bad.status === 400, 'race-data missing round -> 400');

    const ok = await worker.fetch(
      new Request('http://localhost/api/race-data?year=2026&round=1'),
      baseEnv,
      {},
    );
    assert(ok.status === 200, `race-data expected 200, got ${ok.status}`);
    const data = (await ok.json()) as any;
    assert(Array.isArray(data.drivers) && data.drivers.length === 2, 'race-data drivers');
    assert(typeof data.wikitexts.grid === 'string', 'grid wikitext');
    assert(typeof data.wikitexts.qualifying === 'string', 'qualifying wikitext');
    assert(typeof data.wikitexts.race === 'string', 'race wikitext');
    assert(data.wikitexts.sprint.includes('No sprint data'), 'no sprint fallback message');
    assert(typeof data.wikitexts.standings === 'string', 'standings wikitext');
    console.log('PASS: GET /api/race-data');
  }
}

async function testScrapePracticeRoute(baseEnv: Record<string, any>): Promise<void> {
  globalThis.fetch = makeMockFetch({ turnstileOk: false, emptySchedule: true }) as any;
  const secretEnv = { ...baseEnv, TURNSTILE_SECRET_KEY: 'secret-key' };

  const blocked = await worker.fetch(
    jsonReq('https://dashboard.example.com/api/scrape-practice', {
      year: 2026,
      round: 1,
      turnstileToken: 'bad',
    }),
    secretEnv,
    {},
  );
  assert(blocked.status === 403, `turnstile failure -> 403, got ${blocked.status}`);

  const fb = await worker.fetch(
    jsonReq('https://dashboard.example.com/api/scrape-practice', {
      year: 2026,
      round: 1,
      fallbackOnly: true,
    }),
    secretEnv,
    {},
  );
  assert(fb.status === 200, `fallbackOnly bypass -> 200, got ${fb.status}`);
  const fbData = (await fb.json()) as any;
  assert(typeof fbData.wikitext === 'string', 'fallbackOnly wikitext');

  const bad = await worker.fetch(jsonReq('http://localhost/api/scrape-practice', {}), baseEnv, {});
  assert(bad.status === 400, 'scrape-practice missing params -> 400');

  const freshKvEnv = { ...baseEnv, F1_WIKI_STATE: createMemoryKv() };
  const ssrf = await worker.fetch(
    jsonReq('http://localhost/api/scrape-practice', {
      year: 2026,
      round: 1,
      url: 'https://evil.example/practice/1',
    }),
    freshKvEnv,
    {},
  );
  assert(ssrf.status === 400, `disallowed practice URL -> 400, got ${ssrf.status}`);

  const noUrl = await worker.fetch(
    jsonReq('http://localhost/api/scrape-practice', { year: 2026, round: 1 }),
    freshKvEnv,
    {},
  );
  assert(noUrl.status === 400, `missing URL without schedule -> 400, got ${noUrl.status}`);

  const pasted = await worker.fetch(
    jsonReq('http://localhost/api/scrape-practice', {
      year: 2026,
      round: 1,
      pastedHtml:
        '<table><tr><td>1</td><td>1</td><td>Max Verstappen</td><td>Red Bull</td><td>1:20.123</td><td>15</td></tr></table>',
    }),
    baseEnv,
    {},
  );
  assert(pasted.status === 200, `pastedHtml -> 200, got ${pasted.status}`);
  const pastedData = (await pasted.json()) as any;
  assert(typeof pastedData.wikitext === 'string', 'pastedHtml wikitext');
  console.log('PASS: POST /api/scrape-practice');
}

async function testWikiReadAndLoginRoutes(baseEnv: Record<string, any>): Promise<void> {
  // 8. /api/wiki-status and /api/wiki-content
  {
    globalThis.fetch = makeMockFetch({
      wikiExists: true,
      wikiContent: 'Sample wiki content',
    }) as any;
    const bad = await worker.fetch(
      jsonReq('http://localhost/api/wiki-status', { domain: 'f1.fandom.com' }),
      baseEnv,
      {},
    );
    assert(bad.status === 400, 'wiki-status missing title -> 400');

    const ssrf1 = await worker.fetch(
      jsonReq('http://localhost/api/wiki-status', { domain: 'evil.com', title: 'Test' }),
      baseEnv,
      {},
    );
    assert(ssrf1.status === 400, 'wiki-status SSRF -> 400');

    const okStatus = await worker.fetch(
      jsonReq('http://localhost/api/wiki-status', {
        domain: 'f1.fandom.com',
        title: '2026 Australian Grand Prix',
      }),
      baseEnv,
      {},
    );
    assert(okStatus.status === 200, 'wiki-status valid -> 200');
    assert(((await okStatus.json()) as any).exists === true, 'wiki-status exists true');

    const ssrf2 = await worker.fetch(
      jsonReq('http://localhost/api/wiki-content', { domain: 'http://127.0.0.1', title: 'Test' }),
      baseEnv,
      {},
    );
    assert(ssrf2.status === 400, 'wiki-content SSRF -> 400');

    const okContent = await worker.fetch(
      jsonReq('http://localhost/api/wiki-content', {
        domain: 'f1.fandom.com',
        title: '2026 Australian Grand Prix',
      }),
      baseEnv,
      {},
    );
    assert(okContent.status === 200, 'wiki-content valid -> 200');
    const contentData = (await okContent.json()) as any;
    assert(
      contentData.exists === true && contentData.content === 'Sample wiki content',
      'wiki-content payload',
    );
    console.log('PASS: POST /api/wiki-status and /api/wiki-content');
  }

  // 9. /api/wiki-login-test
  {
    const missing = await worker.fetch(
      jsonReq('http://localhost/api/wiki-login-test', { domain: 'f1.fandom.com' }),
      baseEnv,
      {},
    );
    assert(missing.status === 400, 'login-test missing creds -> 400');

    globalThis.fetch = makeMockFetch({ wikiLoginOk: false }) as any;
    const fail = await worker.fetch(
      jsonReq('http://localhost/api/wiki-login-test', {
        domain: 'f1.fandom.com',
        username: 'Bot',
        password: 'wrong',
      }),
      baseEnv,
      {},
    );
    assert(fail.status === 401, `login-test fail -> 401, got ${fail.status}`);

    globalThis.fetch = makeMockFetch({ wikiLoginOk: true }) as any;
    const ok = await worker.fetch(
      jsonReq('http://localhost/api/wiki-login-test', {
        domain: 'f1.fandom.com',
        username: 'Bot',
        password: 'ok',
      }),
      baseEnv,
      {},
    );
    assert(ok.status === 200 && ((await ok.json()) as any).success === true, 'login-test success');
    console.log('PASS: POST /api/wiki-login-test');
  }
}

async function testPublishRoute(baseEnv: Record<string, any>): Promise<void> {
  const editedPages: Array<{ title: string; text: string; summary: string }> = [];
  globalThis.fetch = makeMockFetch({ wikiLoginOk: true, editedPages }) as any;
  const guardEnv = {
    ...baseEnv,
    F1_WIKI_STATE: createMemoryKv(),
    WIKI_BOT_USERNAME: 'Bot@Test',
    WIKI_BOT_PASSWORD: 'secret',
    DASHBOARD_OWNER_TOKEN: 'owner-tok',
  };

  const badOwner = await worker.fetch(
    jsonReq('http://localhost/api/publish', {
      domain: 'f1.fandom.com',
      username: 'Bot@Test',
      password: 'secret',
      title: '2026 Australian Grand Prix',
      text: 'hello',
      ownerToken: 'bad',
    }),
    guardEnv,
    {},
  );
  assert(badOwner.status === 403, `bad ownerToken -> 403, got ${badOwner.status}`);

  const badTitle = await worker.fetch(
    jsonReq('http://localhost/api/publish', {
      domain: 'f1.fandom.com',
      username: 'Bot@Test',
      password: 'secret',
      title: 'Main Page',
      text: 'hello',
      ownerToken: 'owner-tok',
    }),
    guardEnv,
    {},
  );
  assert(badTitle.status === 400, `disallowed title -> 400, got ${badTitle.status}`);

  const badUser = await worker.fetch(
    jsonReq('http://localhost/api/publish', {
      domain: 'f1.fandom.com',
      username: 'Evil',
      password: 'secret',
      title: '2026 Australian Grand Prix',
      text: 'hello',
      ownerToken: 'owner-tok',
    }),
    guardEnv,
    {},
  );
  assert(badUser.status === 401, `wrong bot user -> 401, got ${badUser.status}`);

  const okSection = await worker.fetch(
    jsonReq('http://localhost/api/publish', {
      domain: 'f1.fandom.com',
      username: 'Bot@Test',
      password: 'secret',
      title: '2026 Australian Grand Prix',
      sectionHeader: '===Results===',
      currentFullText: '===Results===\nOld\n===Standings===\nKeep',
      text: '===Results===\nNew',
      ownerToken: 'owner-tok',
    }),
    guardEnv,
    {},
  );
  assert(okSection.status === 200, `section publish -> 200, got ${okSection.status}`);
  assert(
    editedPages.length === 1 &&
      editedPages[0].text.includes('New') &&
      editedPages[0].text.includes('Keep'),
    'section edit preserved sibling section',
  );
  console.log('PASS: POST /api/publish');
}

async function testStatsRoutes(baseEnv: Record<string, any>): Promise<void> {
  // 11. /api/stats-preview (normal + StatsF1 down)
  {
    const bad = await worker.fetch(new Request('http://localhost/api/stats-preview'), baseEnv, {});
    assert(bad.status === 400, 'stats-preview missing round -> 400');

    globalThis.fetch = makeMockFetch({ wikiExists: false, statsF1Ok: false }) as any;
    const ok = await worker.fetch(
      new Request('http://localhost/api/stats-preview?round=1'),
      { ...baseEnv, F1_WIKI_STATE: createMemoryKv() },
      {},
    );
    assert(ok.status === 200, `stats-preview -> 200, got ${ok.status}`);
    const data = (await ok.json()) as any;
    assert(
      Array.isArray(data.previewResults) && data.previewResults.length === 21,
      '21 stats templates returned',
    );
    assert(
      data.verification.success === false && data.verification.mismatches.length > 0,
      'StatsF1 down reported gracefully',
    );
    console.log('PASS: GET /api/stats-preview');
  }

  // 12. /api/publish-stats
  {
    const editedPages: Array<{ title: string; text: string; summary: string }> = [];
    globalThis.fetch = makeMockFetch({ wikiLoginOk: true, wikiExists: false, editedPages }) as any;
    const statsEnv = {
      ...baseEnv,
      F1_WIKI_STATE: createMemoryKv(),
      WIKI_BOT_USERNAME: 'Bot@Test',
      WIKI_BOT_PASSWORD: 'secret',
    };

    const missingRound = await worker.fetch(
      jsonReq('http://localhost/api/publish-stats', {
        domain: 'f1.fandom.com',
        username: 'Bot@Test',
        password: 'secret',
        templatesToUpdate: ['Wins'],
      }),
      statsEnv,
      {},
    );
    assert(missingRound.status === 400, 'publish-stats missing round -> 400');

    const badTpl = await worker.fetch(
      jsonReq('http://localhost/api/publish-stats', {
        domain: 'f1.fandom.com',
        username: 'Bot@Test',
        password: 'secret',
        round: 1,
        templatesToUpdate: ['Bogus'],
      }),
      statsEnv,
      {},
    );
    assert(badTpl.status === 400, 'publish-stats bad template -> 400');

    const ok = await worker.fetch(
      jsonReq('http://localhost/api/publish-stats', {
        domain: 'f1.fandom.com',
        username: 'Bot@Test',
        password: 'secret',
        round: 1,
        templatesToUpdate: ['Wins'],
      }),
      statsEnv,
      {},
    );
    assert(ok.status === 200, `publish-stats -> 200, got ${ok.status}`);
    const data = (await ok.json()) as any;
    assert(
      data.success === true && data.publishResults[0].status === 'Not found',
      'non-existent template reports Not found',
    );
    console.log('PASS: POST /api/publish-stats');
  }
}

async function runTests(): Promise<void> {
  const originalFetch = globalThis.fetch;
  try {
    const kv = createMemoryKv();
    const baseEnv = {
      DEFAULT_WIKI_DOMAIN: 'f1.fandom.com',
      TURNSTILE_SITE_KEY: 'test-site-key-123',
      F1_WIKI_STATE: kv,
    };

    await testCoreRoutes(baseEnv);
    await testReadDataRoutes(baseEnv);
    await testScrapePracticeRoute(baseEnv);
    await testWikiReadAndLoginRoutes(baseEnv);
    await testPublishRoute(baseEnv);
    await testStatsRoutes(baseEnv);

    console.log('verify-http-router: all assertions passed');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

runTests().catch((err) => {
  console.error('FAIL:', err.message);
  process.exit(1);
});
