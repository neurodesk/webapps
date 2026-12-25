import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

// Verifies Ceph AI offline in the packaged desktop bundle: selects the bundled CC-BY-4.0 Aariz
// clinical lateral cephalogram, runs real HRNet-W32 ONNX inference on WASM, and validates the
// 29-landmark JSON report and calibrated CSV downloads.
export async function verifyOffline(page, { download }) {
  await selectExample(page, 'aariz-clinical-ceph');
  await expect(page.locator('#runBtn')).toBeEnabled({ timeout: 30000 });
  await page.locator('#settingsSection').evaluate((el) => { el.open = true; });
  await page.locator('#backend').selectOption('wasm');
  await page.locator('#runBtn').click();
  await expect(page.locator('#statusText')).toContainText('Detected 29 landmarks', { timeout: 180000 });
  await expect(page.locator('#outputSection')).toHaveAttribute('open', '');

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const report = await download(row('Report (JSON)'));
  const parsed = JSON.parse(report.bytes.toString('utf8'));
  assert.equal(parsed.app.id, 'ceph-ai');
  assert.equal(parsed.researchOnly, true);
  assert.equal(parsed.landmarks.length, 29);
  assert.equal(parsed.calibrated, true);
  assert.ok(parsed.summary.snaDeg > 70 && parsed.summary.snaDeg < 95, `SNA ${parsed.summary.snaDeg}`);

  const csv = await download(row('(CSV)'));
  assert.match(csv.bytes.toString('utf8'), /measurement,sna,SNA,/);
  return { filename: report.filename, snaDeg: parsed.summary.snaDeg, snbDeg: parsed.summary.snbDeg };
}
