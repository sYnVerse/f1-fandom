import { test, expect } from '@playwright/test';

test.describe('Worker HTTP API (live wrangler dev)', () => {
  test('serves SPA HTML with injected Turnstile site key on / and /index.html', async ({
    request,
  }) => {
    for (const path of ['/', '/index.html']) {
      const res = await request.get(path);
      expect(res.status()).toBe(200);
      expect(res.headers()['content-type']).toContain('text/html');
      const html = await res.text();
      expect(html).toContain('F1 Wiki Automator');
      expect(html).not.toContain('__TURNSTILE_SITE_KEY__');
      expect(html).toMatch(/data-sitekey="[^"]+"/);
    }
  });

  test('handles OPTIONS CORS preflight with 204 and CORS headers', async ({ request }) => {
    const res = await request.fetch('/api/schedule', { method: 'OPTIONS' });
    expect(res.status()).toBe(204);
    expect(res.headers()['access-control-allow-origin']).toBe('*');
    expect(res.headers()['access-control-allow-methods']).toContain('POST');
  });

  test('returns 404 JSON for unknown routes', async ({ request }) => {
    const res = await request.get('/api/unknown-endpoint');
    expect(res.status()).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  test('validates required query parameters on GET endpoints', async ({ request }) => {
    const endpoints = [
      '/api/schedule',
      '/api/generate-blank-gp',
      '/api/generate-blank-gp?year=2026',
      '/api/race-data',
      '/api/race-data?year=2026',
      '/api/stats-preview',
    ];
    for (const url of endpoints) {
      const res = await request.get(url);
      expect(res.status(), `${url} should return 400`).toBe(400);
      const body = await res.json();
      expect(typeof body.error).toBe('string');
    }
  });

  test('blocks SSRF domains on /api/wiki-status and /api/wiki-content', async ({ request }) => {
    const badDomains = [
      'example.com',
      'http://127.0.0.1',
      'https://127.0.0.1',
      'f1.fandom.com.evil.com',
      'https://user:pass@f1.fandom.com',
      '169.254.169.254',
      'http://f1.fandom.com',
      'f1.fandom.com:8443',
    ];
    for (const endpoint of ['/api/wiki-status', '/api/wiki-content']) {
      const missing = await request.post(endpoint, { data: { domain: 'f1.fandom.com' } });
      expect(missing.status()).toBe(400);

      for (const domain of badDomains) {
        const res = await request.post(endpoint, {
          data: { domain, title: '2026 Australian Grand Prix' },
        });
        expect(res.status(), `${endpoint} should reject ${domain}`).toBe(400);
      }
    }
  });

  test('validates /api/wiki-login-test and /api/scrape-practice payloads', async ({ request }) => {
    const loginRes = await request.post('/api/wiki-login-test', {
      data: { domain: 'f1.fandom.com' },
    });
    expect(loginRes.status()).toBe(400);

    const practiceRes = await request.post('/api/scrape-practice', { data: {} });
    expect(practiceRes.status()).toBe(400);
  });

  test('enforces publish guards on /api/publish', async ({ request }) => {
    const badDomain = await request.post('/api/publish', {
      data: {
        domain: 'evil.example',
        username: 'Bot',
        password: 'pw',
        title: '2026 Australian Grand Prix',
        text: 'hello',
      },
    });
    expect(badDomain.status()).toBe(400);

    const missingCreds = await request.post('/api/publish', {
      data: {
        domain: 'f1.fandom.com',
        title: '2026 Australian Grand Prix',
        text: 'hello',
      },
    });
    expect(missingCreds.status()).toBe(401);

    for (const title of ['Main Page', 'MediaWiki:Common.js', 'User:Bot/OtherPage']) {
      const badTitle = await request.post('/api/publish', {
        data: {
          domain: 'f1.fandom.com',
          username: 'Bot',
          password: 'pw',
          title,
          text: 'hello',
        },
      });
      expect(badTitle.status(), `should reject title "${title}"`).toBe(400);
    }

    const emptyText = await request.post('/api/publish', {
      data: {
        domain: 'f1.fandom.com',
        username: 'Bot',
        password: 'pw',
        title: '2026 Australian Grand Prix',
        text: '',
      },
    });
    expect(emptyText.status()).toBe(400);

    const oversized = await request.post('/api/publish', {
      data: {
        domain: 'f1.fandom.com',
        username: 'Bot',
        password: 'pw',
        title: '2026 Australian Grand Prix',
        text: 'x'.repeat(500_001),
      },
    });
    expect(oversized.status()).toBe(400);
  });

  test('enforces guards on /api/publish-stats', async ({ request }) => {
    const missingRound = await request.post('/api/publish-stats', {
      data: {
        domain: 'f1.fandom.com',
        username: 'Bot',
        password: 'pw',
        templatesToUpdate: ['Wins'],
      },
    });
    expect(missingRound.status()).toBe(400);

    const missingCreds = await request.post('/api/publish-stats', {
      data: {
        domain: 'f1.fandom.com',
        round: 1,
        templatesToUpdate: ['Wins'],
      },
    });
    expect(missingCreds.status()).toBe(401);

    const badTemplate = await request.post('/api/publish-stats', {
      data: {
        domain: 'f1.fandom.com',
        username: 'Bot',
        password: 'pw',
        round: 1,
        templatesToUpdate: ['NotARealTemplate'],
      },
    });
    expect(badTemplate.status()).toBe(400);

    const emptyTemplates = await request.post('/api/publish-stats', {
      data: {
        domain: 'f1.fandom.com',
        username: 'Bot',
        password: 'pw',
        round: 1,
        templatesToUpdate: [],
      },
    });
    expect(emptyTemplates.status()).toBe(400);
  });
});
