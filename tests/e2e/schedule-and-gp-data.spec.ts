import { test, expect } from '@playwright/test';
import { expectConsoleLog, mockDashboardApis } from './fixtures';

test.describe('Schedule loading, tabs, GP data, and practice scraping', () => {
  test('loads schedule, defaults to latest completed round, and updates practice URL slugs/IDs', async ({
    page,
  }) => {
    await mockDashboardApis(page);
    await page.goto('/');

    // Default season is 2026; round 22 is in 2099 so round 19 (Sao Paulo) is latest completed
    await expect(page.locator('#season-year')).toHaveValue('2026');
    await expect(page.locator('#race-round')).toHaveValue('19');
    await expect(page.locator('#practice-url-input')).toHaveValue(
      'https://www.formula1.com/en/results/2026/races/1299/brazil/practice/1',
    );

    // 2026 Round 3 (<= 3 uses 1278 + r = 1281) and Japanese -> japan
    await page.locator('#race-round').selectOption('3');
    await expect(page.locator('#practice-url-input')).toHaveValue(
      'https://www.formula1.com/en/results/2026/races/1281/japan/practice/1',
    );

    // 2026 Round 4 (> 3 uses 1280 + r = 1284)
    await page.locator('#race-round').selectOption('4');
    await expect(page.locator('#practice-url-input')).toHaveValue(
      'https://www.formula1.com/en/results/2026/races/1284/miami/practice/1',
    );

    // Abu Dhabi -> united-arab-emirates
    await page.locator('#race-round').selectOption('22');
    await expect(page.locator('#practice-url-input')).toHaveValue(
      'https://www.formula1.com/en/results/2026/races/1302/united-arab-emirates/practice/1',
    );

    // Switch season to 2025
    await page.locator('#season-year').selectOption('2025');
    await expectConsoleLog(page, 'Loaded 1 rounds for season 2025.');
    await expect(page.locator('#race-round')).toHaveValue('1');
    await expect(page.locator('#practice-url-input')).toHaveValue(
      'https://www.formula1.com/en/results/2025/races/1279/australia/practice/1',
    );
  });

  test('defaults to first round when all races are in the future, and handles empty/error schedules', async ({
    page,
  }) => {
    await mockDashboardApis(page, {
      schedule: {
        '2026': [
          {
            round: '1',
            raceName: 'Australian Grand Prix',
            date: '2099-03-08',
            Circuit: { Location: { locality: 'Melbourne', country: 'Australia' } },
          },
          {
            round: '2',
            raceName: 'Chinese Grand Prix',
            date: '2099-03-15',
            Circuit: { Location: { locality: 'Shanghai', country: 'China' } },
          },
        ],
        '2025': [],
      },
    });
    await page.goto('/');
    await expect(page.locator('#race-round')).toHaveValue('1');

    // Empty schedule shows placeholder
    await page.locator('#season-year').selectOption('2025');
    await expectConsoleLog(page, 'Loaded 0 rounds for season 2025.');
    await expect(page.locator('#race-round option')).toHaveText(['No rounds found']);
  });

  test('logs error when schedule API returns 500', async ({ page }) => {
    await mockDashboardApis(page, { scheduleStatus: 500 });
    await page.goto('/');
    await expectConsoleLog(page, 'Error loading schedule:');
  });

  test('updates page status banner for Exists, Missing, and Unknown states', async ({ page }) => {
    await mockDashboardApis(page, { wikiStatus: { exists: true } });
    await page.goto('/');

    await expect(page.locator('#status-banner')).toBeVisible();
    await expect(page.locator('#wiki-status-badge')).toHaveText('Exists');
    await expect(page.locator('#regenerate-page-btn')).toBeVisible();
    await expect(page.locator('#create-page-btn')).toBeHidden();

    // Switch mock to Missing
    await page.route('**/api/wiki-status', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ exists: false }),
      }),
    );
    await page.locator('#race-round').selectOption('1');
    await expect(page.locator('#wiki-status-badge')).toHaveText('Missing');
    await expect(page.locator('#create-page-btn')).toBeVisible();
    await expect(page.locator('#regenerate-page-btn')).toBeHidden();

    // Switch mock to error -> Unknown and hides both buttons
    await page.route('**/api/wiki-status', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'boom' }),
      }),
    );
    await page.locator('#race-round').selectOption('3');
    await expect(page.locator('#wiki-status-badge')).toHaveText('Unknown');
    await expect(page.locator('#create-page-btn')).toBeHidden();
    await expect(page.locator('#regenerate-page-btn')).toBeHidden();
  });

  test('loads blank GP template into full page editor and handles errors', async ({ page }) => {
    await mockDashboardApis(page, {
      wikiStatus: { exists: false },
      blankGp: { wikitext: '{{Infobox Race\n|Name = 2026 São Paulo Grand Prix\n}}' },
    });
    await page.goto('/');
    await expect(page.locator('#create-page-btn')).toBeVisible();

    await page.locator('#create-page-btn').click();
    await expect(page.locator('#wiki-full-page-editor')).toHaveValue(/Infobox Race/);
    await expectConsoleLog(page, 'Blank template generated for');

    await page.route('**/api/generate-blank-gp**', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'fail' }),
      }),
    );
    await page.locator('#create-page-btn').click();
    await expectConsoleLog(page, 'Failed to generate blank template:');
  });

  test('switches cleanly between all 7 tabs', async ({ page }) => {
    await mockDashboardApis(page);
    await page.goto('/');

    const tabs = [
      { label: 'Starting Grid', id: 'tab-grid' },
      { label: 'Qualifying', id: 'tab-quali' },
      { label: 'Sprint', id: 'tab-sprint' },
      { label: 'Race Results', id: 'tab-race' },
      { label: 'World Standings', id: 'tab-standings' },
      { label: 'Wiki Stats', id: 'tab-stats' },
      { label: 'Practice', id: 'tab-practice' },
    ];

    for (const tab of tabs) {
      await page.getByRole('button', { name: tab.label }).click();
      await expect(page.locator(`#${tab.id}`)).toBeVisible();
      await expect(page.locator('.tab-content.active')).toHaveCount(1);
    }
  });

  test('fetches GP data, populates all wikitext editors, and auto-scrapes practice', async ({
    page,
  }) => {
    await mockDashboardApis(page);
    await page.goto('/');

    await page.getByRole('button', { name: 'Fetch GP Data' }).click();
    await expectConsoleLog(
      page,
      'Race results, Grid, Qualifying, and Standings wikitext generated successfully.',
    );
    await expectConsoleLog(page, 'Detected Sprint Race results for this round.');
    await expectConsoleLog(page, 'Practice tables scraped and generated successfully.');

    await expect(page.locator('#practice-wikitext')).toHaveValue('PRACTICE TABLE WIKITEXT');
    await expect(page.locator('#grid-wikitext')).toHaveValue(/Max Verstappen/);
    await expect(page.locator('#quali-wikitext')).toHaveValue(/1:15\.500/);
    await expect(page.locator('#sprint-wikitext')).toHaveValue(/Sprint/);
    await expect(page.locator('#race-wikitext')).toHaveValue(/25/);
    await expect(page.locator('#standings-wikitext')).toHaveValue(/Max Verstappen \|\| 25/);
  });

  test('falls back to DNP table when practice auto-scrape fails', async ({ page }) => {
    const requests: any[] = [];
    await mockDashboardApis(page, {
      scrapePractice: (body) => {
        requests.push(body);
        if (!body.fallbackOnly) {
          return { status: 502, json: { error: 'Cloudflare challenge' } };
        }
        return { status: 200, json: { wikitext: 'DNP FALLBACK PRACTICE TABLE' } };
      },
    });
    await page.goto('/');

    await page.getByRole('button', { name: 'Auto Scrape via API' }).click();
    await expectConsoleLog(page, 'Practice auto scrape failed:');
    await expect(page.locator('#practice-wikitext')).toHaveValue('DNP FALLBACK PRACTICE TABLE');
    expect(requests.length).toBe(2);
    expect(requests[1].fallbackOnly).toBe(true);
  });

  test('validates and parses manually pasted practice HTML', async ({ page }) => {
    let lastBody: any = null;
    await mockDashboardApis(page, {
      scrapePractice: (body) => {
        lastBody = body;
        return { status: 200, json: { wikitext: 'PARSED FROM PASTED HTML' } };
      },
    });
    await page.goto('/');

    // Empty input warns without calling API
    await page.getByRole('button', { name: 'Parse Pasted HTML' }).click();
    await expectConsoleLog(page, 'Pasted HTML is empty.');
    expect(lastBody).toBeNull();

    // Valid HTML posts pastedHtml
    await page.locator('#practice-html-input').fill('<table><tr><td>Max</td></tr></table>');
    await page.getByRole('button', { name: 'Parse Pasted HTML' }).click();
    await expect(page.locator('#practice-wikitext')).toHaveValue('PARSED FROM PASTED HTML');
    await expectConsoleLog(page, 'Pasted HTML parsed successfully');
    expect(lastBody.pastedHtml).toContain('<td>Max</td>');
  });

  test('copies generated wikitext to clipboard', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await mockDashboardApis(page);
    await page.goto('/');

    await page.locator('#practice-wikitext').fill('SAMPLE PRACTICE WIKITEXT');
    await page.locator('#tab-practice').getByRole('button', { name: 'Copy' }).click();
    await expectConsoleLog(page, 'Copied wikitext from practice-wikitext to clipboard!');
    const clipText = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipText).toBe('SAMPLE PRACTICE WIKITEXT');
  });
});
