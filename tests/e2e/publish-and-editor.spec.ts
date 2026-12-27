import { test, expect } from '@playwright/test';
import { expectConsoleLog, fillBotCredentials, mockDashboardApis } from './fixtures';

test.describe('Full page editor and wiki publish flows', () => {
  test('fetches existing, missing, and error states for full page editor', async ({ page }) => {
    await mockDashboardApis(page, {
      wikiContent: { exists: true, content: '== Current Wiki Page ==\nSome content' },
    });
    await page.goto('/');

    await page.getByRole('button', { name: 'Fetch Current Wiki Page' }).click();
    await expect(page.locator('#wiki-full-page-editor')).toHaveValue(
      '== Current Wiki Page ==\nSome content',
    );
    await expectConsoleLog(page, 'loaded successfully');

    // Missing page clears editor
    await page.route('**/api/wiki-content', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ exists: false, content: '' }),
      }),
    );
    await page.getByRole('button', { name: 'Fetch Current Wiki Page' }).click();
    await expect(page.locator('#wiki-full-page-editor')).toHaveValue('');
    await expectConsoleLog(page, 'does not exist yet.');

    // Error response logs error
    await page.route('**/api/wiki-content', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Host is not allowlisted' }),
      }),
    );
    await page.getByRole('button', { name: 'Fetch Current Wiki Page' }).click();
    await expectConsoleLog(page, 'Error loading page text: Host is not allowlisted');
  });

  test('validates and performs sandbox test edit with owner token', async ({ page }) => {
    let publishPayload: any = null;
    await mockDashboardApis(page, {
      publish: (body) => {
        publishPayload = body;
        return { status: 200, json: { success: true } };
      },
    });
    await page.goto('/');

    // Empty sandbox warns without API call
    await page.getByRole('button', { name: 'Perform Test Edit on Sandbox' }).click();
    await expectConsoleLog(page, 'Sandbox page path is empty.');
    expect(publishPayload).toBeNull();

    await fillBotCredentials(page, {
      username: 'TestBot@Auto',
      password: 'pw',
      sandbox: 'User:TestBot/Sandbox',
      ownerToken: 'my-owner-token',
    });
    await page.getByRole('button', { name: 'Perform Test Edit on Sandbox' }).click();
    await expectConsoleLog(page, 'Test edit published successfully!');
    expect(publishPayload.title).toBe('User:TestBot/Sandbox');
    expect(publishPayload.isTest).toBe(true);
    expect(publishPayload.ownerToken).toBe('my-owner-token');
    expect(publishPayload.text).toContain('== Bot Test ==');
    expect(publishPayload.turnstileToken).toBe('mock-turnstile-token');
  });

  test('publishes section with currentFullText and handles validation and failures', async ({
    page,
  }) => {
    const publishPayloads: any[] = [];
    await mockDashboardApis(page, {
      wikiContent: { exists: true, content: '===Practice Results===\nOld\n===Grid===\nKeep' },
      publish: (body) => {
        publishPayloads.push(body);
        if (body.text.includes('TRIGGER_FAIL')) {
          return {
            status: 403,
            json: { success: false, error: 'Owner token required or invalid' },
          };
        }
        return { status: 200, json: { success: true } };
      },
    });
    await page.goto('/');

    // Missing credentials warns
    await page.getByRole('button', { name: 'Publish Practice Section' }).click();
    await expectConsoleLog(page, 'Bot credentials missing.');

    // Fill creds, empty wikitext warns
    await fillBotCredentials(page, { username: 'Bot@Test', password: 'pw', ownerToken: 'tok-1' });
    await page.getByRole('button', { name: 'Publish Practice Section' }).click();
    await expectConsoleLog(page, 'Wikitext content to publish is empty.');
    expect(publishPayloads.length).toBe(0);

    // Valid publish fetches currentFullText then posts sectionHeader
    await page.locator('#practice-wikitext').fill('===Practice Results===\nUpdated');
    await page.getByRole('button', { name: 'Publish Practice Section' }).click();
    await expectConsoleLog(page, 'Successfully updated section "===Practice Results==="');
    expect(publishPayloads.length).toBe(1);
    expect(publishPayloads[0].sectionHeader).toBe('===Practice Results===');
    expect(publishPayloads[0].currentFullText).toContain('===Grid===');
    expect(publishPayloads[0].ownerToken).toBe('tok-1');

    // Error handling
    await page.locator('#practice-wikitext').fill('TRIGGER_FAIL');
    await page.getByRole('button', { name: 'Publish Practice Section' }).click();
    await expectConsoleLog(page, 'Error publishing section: Owner token required or invalid');
  });

  test('publishes full page content with validation and error handling', async ({ page }) => {
    let payload: any = null;
    await mockDashboardApis(page, {
      publish: (body) => {
        payload = body;
        return { status: 200, json: { success: true } };
      },
    });
    await page.goto('/');

    await page.getByRole('button', { name: 'Deploy Full Page Content' }).click();
    await expectConsoleLog(page, 'Bot credentials missing.');

    await fillBotCredentials(page, {
      username: 'Bot@Test',
      password: 'pw',
      ownerToken: 'full-tok',
    });
    await page.getByRole('button', { name: 'Deploy Full Page Content' }).click();
    await expectConsoleLog(page, 'Wikitext editor is empty.');

    await page.locator('#wiki-full-page-editor').fill('{{Infobox Race}}\n== Summary ==');
    await page.getByRole('button', { name: 'Deploy Full Page Content' }).click();
    await expectConsoleLog(page, 'Successfully deployed complete page');
    expect(payload.title).toBe('2026 São Paulo Grand Prix');
    expect(payload.text).toBe('{{Infobox Race}}\n== Summary ==');
    expect(payload.ownerToken).toBe('full-tok');
  });
});
