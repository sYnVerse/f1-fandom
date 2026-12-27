import { test, expect } from '@playwright/test';
import { expectConsoleLog, fillBotCredentials, mockDashboardApis } from './fixtures';

test.describe('Dashboard boot, credentials, and connection testing', () => {
  test('renders core layout without console errors or uncaught exceptions', async ({ page }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await mockDashboardApis(page);
    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Automator Dashboard' })).toBeVisible();
    await expect(page.locator('#wiki-domain')).toHaveValue('f1.fandom.com');
    await expect(page.locator('.tab-btn')).toHaveCount(7);
    await expect(page.locator('#wiki-full-page-editor')).toBeVisible();
    await expect(page.locator('footer')).toContainText('f1.fandom.com');
    await expectConsoleLog(page, 'Loaded 5 rounds for season 2026.');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('stores secrets only in sessionStorage and non-secrets in localStorage', async ({
    page,
  }) => {
    await mockDashboardApis(page);
    await page.goto('/');

    await fillBotCredentials(page, {
      domain: 'f1.fandom.com',
      username: 'MyBot@Automator',
      password: 'super-secret-password',
      sandbox: 'User:MyBot/Sandbox',
      ownerToken: 'owner-secret-token',
    });
    await page.getByRole('button', { name: 'Save Settings (Session)' }).click();
    await expectConsoleLog(page, 'Settings saved (password kept in session only');
    await expectConsoleLog(page, 'Wiki login successful!');

    const storage = await page.evaluate(() => ({
      local: localStorage.getItem('f1_wiki_credentials'),
      sessionPassword: sessionStorage.getItem('f1_wiki_bot_password'),
      sessionOwner: sessionStorage.getItem('f1_wiki_owner_token'),
    }));

    const parsedLocal = JSON.parse(storage.local || '{}');
    expect(parsedLocal.wikiDomain).toBe('f1.fandom.com');
    expect(parsedLocal.botUsername).toBe('MyBot@Automator');
    expect(parsedLocal.sandboxPage).toBe('User:MyBot/Sandbox');
    expect(parsedLocal.botPassword).toBeUndefined();
    expect(parsedLocal.ownerToken).toBeUndefined();
    expect(storage.sessionPassword).toBe('super-secret-password');
    expect(storage.sessionOwner).toBe('owner-secret-token');

    // Reload preserves all fields within the same session
    await page.reload();
    await expect(page.locator('#bot-username')).toHaveValue('MyBot@Automator');
    await expect(page.locator('#bot-password')).toHaveValue('super-secret-password');
    await expect(page.locator('#sandbox-page')).toHaveValue('User:MyBot/Sandbox');
    await expect(page.locator('#owner-token')).toHaveValue('owner-secret-token');

    // Clearing password and owner token removes them from sessionStorage
    await page.locator('#bot-password').fill('');
    await page.locator('#owner-token').fill('');
    await page.getByRole('button', { name: 'Save Settings (Session)' }).click();

    const cleared = await page.evaluate(() => ({
      sessionPassword: sessionStorage.getItem('f1_wiki_bot_password'),
      sessionOwner: sessionStorage.getItem('f1_wiki_owner_token'),
    }));
    expect(cleared.sessionPassword).toBeNull();
    expect(cleared.sessionOwner).toBeNull();
  });

  test('migrates legacy botPassword from localStorage to sessionStorage', async ({ page }) => {
    await mockDashboardApis(page);
    await page.addInitScript(() => {
      localStorage.setItem(
        'f1_wiki_credentials',
        JSON.stringify({
          wikiDomain: 'f1.fandom.com',
          botUsername: 'LegacyBot@Auto',
          botPassword: 'legacy-password',
          sandboxPage: 'User:LegacyBot/Sandbox',
        }),
      );
    });
    await page.goto('/');

    await expectConsoleLog(page, 'Migrated bot password from localStorage to sessionStorage.');
    await expect(page.locator('#bot-password')).toHaveValue('legacy-password');

    const storage = await page.evaluate(() => ({
      local: JSON.parse(localStorage.getItem('f1_wiki_credentials') || '{}'),
      session: sessionStorage.getItem('f1_wiki_bot_password'),
    }));
    expect(storage.local.botPassword).toBeUndefined();
    expect(storage.session).toBe('legacy-password');
  });

  test('handles corrupted localStorage JSON gracefully', async ({ page }) => {
    await mockDashboardApis(page);
    await page.addInitScript(() => {
      localStorage.setItem('f1_wiki_credentials', '{not valid json');
    });
    await page.goto('/');

    await expectConsoleLog(page, 'Failed to parse saved credentials.');
    await expect(page.locator('#wiki-domain')).toHaveValue('f1.fandom.com');
  });

  test('handles empty credentials, success, and 401 failure on Test Bot Connection', async ({
    page,
  }) => {
    let loginCalls = 0;
    await mockDashboardApis(page, {
      wikiLogin: { success: true },
    });
    await page.route('**/api/wiki-login-test', async (route) => {
      loginCalls++;
      const body = route.request().postDataJSON();
      if (body.password === 'bad-pass') {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: 'Invalid bot password' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true }),
      });
    });

    await page.goto('/');

    // Empty credentials warn without API call
    await page.getByRole('button', { name: 'Test Bot Connection' }).click();
    await expectConsoleLog(page, 'Credentials empty. Update settings.');
    expect(loginCalls).toBe(0);

    // Valid credentials show online status
    await fillBotCredentials(page, { username: 'Bot@Test', password: 'good-password' });
    await page.getByRole('button', { name: 'Test Bot Connection' }).click();
    await expect(page.locator('#status-dot')).toHaveClass(/online/);
    await expect(page.locator('#status-text')).toHaveText('Connected as Bot@Test');
    expect(loginCalls).toBe(1);

    // Failed login resets status dot and logs error
    await page.locator('#bot-password').fill('bad-pass');
    await page.getByRole('button', { name: 'Test Bot Connection' }).click();
    await expect(page.locator('#status-dot')).not.toHaveClass(/online/);
    await expect(page.locator('#status-text')).toHaveText('Disconnected / Auth Error');
    await expectConsoleLog(page, 'Wiki connection failed: Invalid bot password');
    expect(loginCalls).toBe(2);
  });
});
