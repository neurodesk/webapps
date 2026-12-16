import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { expect } from '@playwright/test';

// Only generated test volumes take this path. The reference files were
// compressed on Unix, but gzip records the host OS in byte 9 (RFC 1952).
// The app accepts reference landmarks only for the exact pinned file.
export function pinnedDentalGzip(bytes, reference) {
  const buffer = Buffer.from(bytes);
  buffer[9] = 3;
  assert.equal(createHash('sha256').update(buffer).digest('hex'), reference.sha256,
    `Generated fixture differs from ${reference.name} after normalizing the gzip OS byte`);
  return buffer;
}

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
