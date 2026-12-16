import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

// Use the same file inputs as the browser tests for upload-only apps.
export function dentalReportWorkflow(appId, load, expectedStatus, checkReport) {
  return async function verifyOffline(page, { download }) {
    if (typeof load === 'function') {
      await load(page);
    } else {
      await page.locator('select[data-neurodesk-example]').selectOption(load);
      await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', {
        timeout: 120000,
      });
    }
    await page.locator('#runButton, #runBtn').click({ timeout: 60000 });
    await expect(page.locator('#statusText')).toContainText(expectedStatus, { timeout: 60000 });
    const report = await download('#resultList .nd-volume-toggle:has-text("(JSON)") .nd-download-btn');
    const payload = JSON.parse(report.bytes.toString('utf8'));
    assert.equal(payload.app.id ?? payload.app, appId);
    checkReport?.(payload);
    return { filename: report.filename, bytes: report.bytes.length };
  };
}
