import { test, expect } from '@playwright/test';
import { expectConsoleLog, fillBotCredentials, mockDashboardApis } from './fixtures';

test.describe('Wiki Stats panel, console logs, and responsive layout', () => {
  test('blocks stats preview for non-2026 seasons', async ({ page }) => {
    let previewCalled = false;
    await mockDashboardApis(page, {
      statsPreview: () => {
        previewCalled = true;
        return { status: 200, json: { previewResults: [] } };
      },
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Wiki Stats' }).click();

    await page.locator('#season-year').selectOption('2025');
    await page.getByRole('button', { name: 'Preview Stats Updates' }).click();
    await expectConsoleLog(page, 'Stats sync is only supported for the 2026 season and onwards.');
    expect(previewCalled).toBe(false);
  });

  test('previews stats (verified), toggles wikitext, refreshes cache, and deploys selected templates', async ({
    page,
  }) => {
    const previewUrls: string[] = [];
    let deployBody: any = null;
    await mockDashboardApis(page, {
      statsPreview: (url) => {
        previewUrls.push(url.toString());
        return {
          status: 200,
          json: {
            round: 19,
            verification: {
              success: true,
              mismatches: [],
              statsF1Results: [
                { driverId: 'max_verstappen', position: '1', points: 25, status: 'Finished' },
              ],
              jolpiResults: [
                {
                  driverId: 'max_verstappen',
                  driverName: 'Max VERSTAPPEN',
                  position: '1',
                  points: 25,
                },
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
          },
        };
      },
      publishStats: (body) => {
        deployBody = body;
        return {
          status: 200,
          json: {
            success: true,
            publishResults: [
              { template: 'Wins', status: 'Updated' },
              { template: 'Poles', status: 'No changes' },
              { template: 'Entries', status: 'Not found' },
            ],
          },
        };
      },
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Wiki Stats' }).click();

    await expect(page.locator('#deploy-stats-btn')).toBeDisabled();
    await page.getByRole('button', { name: 'Preview Stats Updates' }).click();

    await expect(page.locator('#stats-preview-container')).toContainText(
      '[Verified] Classification Matches StatsF1.com',
    );
    await expect(page.locator('#check-Wins')).toBeChecked();
    await expect(page.locator('#check-Poles')).not.toBeChecked();
    await expect(page.locator('#check-SprintWins')).toHaveCount(0);
    await expect(page.locator('#deploy-stats-btn')).toBeEnabled();

    // Toggle wikitext viewer
    const viewBtn = page
      .locator('#stats-preview-container')
      .getByRole('button', { name: 'View Wikitext' })
      .first();
    await viewBtn.click();
    await expect(page.locator('#textarea-Wins')).toBeVisible();
    await expect(page.locator('#textarea-Wins')).toHaveValue(
      '{{#switch:{{{1}}}|Max Verstappen=64}}',
    );
    await page
      .locator('#stats-preview-container')
      .getByRole('button', { name: 'Hide Wikitext' })
      .first()
      .click();
    await expect(page.locator('#textarea-Wins')).toBeHidden();

    // Refresh stats cache passes refresh=true
    await page.getByRole('button', { name: /Refresh Stats Cache/ }).click();
    await expect(async () => {
      expect(previewUrls.some((u) => u.includes('refresh=true'))).toBe(true);
    }).toPass();

    // Deploy validates missing credentials
    await page.getByRole('button', { name: 'Deploy Stats Templates' }).click();
    await expectConsoleLog(page, 'Bot credentials missing.');

    // Deploy validates no checkboxes selected
    await fillBotCredentials(page, {
      username: 'Bot@Stats',
      password: 'pw',
      ownerToken: 'stats-tok',
    });
    await page.locator('#check-Wins').uncheck();
    await page.getByRole('button', { name: 'Deploy Stats Templates' }).click();
    await expectConsoleLog(page, 'No templates selected for deployment.');

    // Deploy selected template
    await page.locator('#check-Wins').check();
    await page.getByRole('button', { name: 'Deploy Stats Templates' }).click();
    await expectConsoleLog(page, 'Template:Stats/Wins successfully updated on wiki!');
    await expectConsoleLog(page, 'Template:Stats/Poles already up to date.');
    await expectConsoleLog(page, 'Template:Stats/Entries deployment status: Not found');
    expect(deployBody.templatesToUpdate).toEqual(['Wins']);
    expect(deployBody.ownerToken).toBe('stats-tok');
  });

  test('renders mismatch banner and escapes HTML in StatsF1 verification payloads (XSS guard)', async ({
    page,
  }) => {
    let xssTriggered = false;
    await page.exposeFunction('__xssHit', () => {
      xssTriggered = true;
    });

    await mockDashboardApis(page, {
      statsPreview: () => ({
        status: 200,
        json: {
          round: 19,
          verification: {
            success: false,
            mismatches: ['<img src=x onerror="window.__xssHit()">'],
            statsF1Results: [
              {
                driverId: 'max_verstappen',
                position: '2',
                points: 18,
                status: '<script>window.__xssHit()</script>',
              },
            ],
            jolpiResults: [
              {
                driverId: 'max_verstappen',
                driverName: '<b>Max</b>',
                position: '1',
                points: 25,
              },
            ],
          },
          previewResults: [],
        },
      }),
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Wiki Stats' }).click();
    await page.getByRole('button', { name: 'Preview Stats Updates' }).click();

    await expect(page.locator('#stats-preview-container')).toContainText('[Mismatch Detected]');
    await expect(page.locator('#stats-preview-container')).toContainText('<img src=x');
    await expect(page.locator('#stats-preview-container')).toContainText('<b>Max</b>');
    expect(xssTriggered).toBe(false);
  });

  test('re-enables Deploy button when publish-stats fails', async ({ page }) => {
    await mockDashboardApis(page, {
      publishStats: () => ({ status: 500, json: { success: false, error: 'Wiki API down' } }),
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Wiki Stats' }).click();
    await page.getByRole('button', { name: 'Preview Stats Updates' }).click();
    await expect(page.locator('#deploy-stats-btn')).toBeEnabled();

    await fillBotCredentials(page, { username: 'Bot@Stats', password: 'pw' });
    await page.getByRole('button', { name: 'Deploy Stats Templates' }).click();
    await expectConsoleLog(page, 'Stats deployment failed: Wiki API down');
    await expect(page.locator('#deploy-stats-btn')).toBeEnabled();
  });

  test('clears console logs when clicking Clear', async ({ page }) => {
    await mockDashboardApis(page);
    await page.goto('/');
    await expectConsoleLog(page, 'Loaded 5 rounds for season 2026.');

    await page.getByRole('button', { name: 'Clear' }).click();
    const lines = page.locator('#console .console-line');
    await expect(lines).toHaveCount(1);
    await expect(lines.first()).toContainText('Console cleared.');
  });

  test('renders key controls cleanly on tablet and mobile viewports', async ({ page }) => {
    await mockDashboardApis(page);

    for (const vp of [
      { width: 768, height: 1024 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(vp);
      await page.goto('/');
      await expect(page.getByRole('heading', { name: 'Automator Dashboard' })).toBeVisible();
      await expect(page.locator('.tabs-nav')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Fetch GP Data' })).toBeVisible();
      await expect(page.locator('#console')).toBeVisible();
    }
  });
});
