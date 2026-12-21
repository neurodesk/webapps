import { test, expect } from '@playwright/test';

test.describe('VIDEPE browser smoke', () => {
  test('opens directly into the workspace with shared Neurodesk shell and loads scalp EEG + ESI demo', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.nd-app-bar:visible')).toHaveCount(1);
    await expect(page.locator('footer#status #statusText.nd-status-text')).toHaveText('Drag and drop files');
    await expect(page.locator('#technicalLog.nd-console-container')).toHaveClass(/collapsed/);

    const selector = page.getByRole('combobox', { name: 'Input', exact: true });
    await expect(selector).toBeVisible();
    await expect(selector).toBeEnabled();

    const state = page.locator('[data-neurodesk-examples]');
    await expect(state).toHaveAttribute('data-example-state', 'idle');

    // Load scalp EEG + eLORETA inverse solution + MRI demo.
    await selector.selectOption('scalp-eeg-eloreta-mri');
    await expect(state).toHaveAttribute('data-example-state', 'ready', { timeout: 180_000 });
    await expect(state).toHaveAttribute('data-example-id', 'scalp-eeg-eloreta-mri');

    // Both EEG viewer and neuroimaging viewer should now be mounted with Reset visible.
    await expect(page.getByRole('button', { name: 'Reset', exact: true })).toBeVisible();
    await expect(page.locator('canvas').first()).toBeVisible();

    // Enable Electrical Source Imaging and click an EEG waveform with realistic 2px pointer
    // jitter on a channel row; uPlot must not swallow the click as a drag.
    const esiBtn = page.getByRole('button', { name: 'Enable Electrical Source Imaging' });
    await expect(esiBtn).toBeEnabled({ timeout: 30_000 });
    await esiBtn.click();
    await expect(page.getByRole('button', { name: 'Disable Electrical Source Imaging' })).toBeVisible();
    const plotBox = await page.locator('.u-over').nth(2).boundingBox();
    expect(plotBox).toBeTruthy();
    const clickX = plotBox.x + plotBox.width * 0.5;
    const clickY = plotBox.y + plotBox.height * 0.5;
    await page.mouse.move(clickX, clickY);
    await page.mouse.down();
    await page.mouse.move(clickX + 2, clickY + 1);
    await page.mouse.up();
    await expect(
      page.getByRole('button', { name: 'Hide layer: Electrical Source Imaging - eLORETA' })
    ).toBeVisible({ timeout: 90_000 });
    await expect(page.locator('footer#status #statusText.nd-status-text')).toHaveText(
      /Electrical Source Imaging at \d+\.\d+ s/
    );

    // Reset returns both drop zones and restores initial status.
    await page.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect(page.locator('footer#status #statusText.nd-status-text')).toHaveText('Drag and drop files');
    expect(errors).toEqual([]);
  });

  test('reports failed example download, supports cancellation, and recovers on retry', async ({ context, page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const selector = page.getByRole('combobox', { name: 'Input', exact: true });
    const state = page.locator('[data-neurodesk-examples]');

    // Intercept at the context level so Service Worker fetches are covered too.
    let mode = 'fail';
    let releasePending = null;
    await context.route(/sub-synth_task-rest_desc-spkavgall_ieeg\.vhdr/, async (route) => {
      if (mode === 'fail') {
        return route.fulfill({
          status: 404,
          headers: { 'access-control-allow-origin': '*' },
          body: 'Not Found',
        });
      }
      if (mode === 'hang') {
        await new Promise((resolve) => {
          releasePending = resolve;
        });
        return route.abort('aborted');
      }
      return route.continue();
    });

    // 1. Non-retryable HTTP failure surfaces an error and leaves the selector re-enabled.
    await selector.selectOption('ieeg-seeg-mri');
    await expect(state).toHaveAttribute('data-example-state', 'error', { timeout: 30_000 });
    await expect(selector).toBeEnabled();

    // 2. Cancellation aborts an in-flight example download cleanly.
    mode = 'hang';
    await selector.selectOption('ieeg-seeg-mri');
    await expect(state).toHaveAttribute('data-example-state', 'loading', { timeout: 10_000 });
    const cancelBtn = page.getByRole('button', { name: 'Cancel example download' });
    await expect(cancelBtn).toBeVisible();
    await cancelBtn.click();
    releasePending?.();
    await expect(state).toHaveAttribute('data-example-state', 'cancelled', { timeout: 15_000 });
    await expect(selector).toBeEnabled();

    // 3. Retry succeeds cleanly once the transient outage clears.
    mode = 'pass';
    await selector.selectOption('ieeg-seeg-mri');
    await expect(state).toHaveAttribute('data-example-state', 'ready', { timeout: 180_000 });
    await expect(state).toHaveAttribute('data-example-id', 'ieeg-seeg-mri');
    await expect(page.getByRole('button', { name: 'Reset', exact: true })).toBeVisible();
  });
});
