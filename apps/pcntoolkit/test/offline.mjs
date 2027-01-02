import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

function buildOfflineCohortCsv(n = 120) {
  const sites = ['SiteA', 'SiteB', 'SiteC'];
  const rows = ['sub_id,age,sex,site,lh_MeanThickness_thickness,rh_MeanThickness_thickness,Left-Hippocampus,Right-Hippocampus,TotalGrayVol'];
  for (let i = 0; i < n; i++) {
    const age = 18 + (i % 55);
    const sex = i % 2 === 0 ? 'F' : 'M';
    const site = sites[i % sites.length];
    const sOff = i % 3 === 0 ? 0.08 : i % 3 === 1 ? -0.05 : 0;
    const noise = Math.sin(i * 1.7) * 0.06;
    const lh = (2.8 - 0.007 * age + sOff + noise).toFixed(4);
    const rh = (2.78 - 0.007 * age + sOff - noise * 0.8).toFixed(4);
    const lhip = (4200 - 12 * age + sOff * 1500 + noise * 900).toFixed(1);
    const rhip = (4300 - 11 * age + sOff * 1400 - noise * 800).toFixed(1);
    const tgv = (680000 - 2100 * age + sOff * 25000 + noise * 18000).toFixed(1);
    rows.push(`sub_${String(i + 1).padStart(3, '0')},${age},${sex},${site},${lh},${rh},${lhip},${rhip},${tgv}`);
  }
  return `${rows.join('\n')}\n`;
}

export async function verifyOffline(page, { download }) {
  const csvBuffer = Buffer.from(buildOfflineCohortCsv(120), 'utf8');
  await page.locator('#datasetInput').setInputFiles({
    name: 'offline-cohort.csv',
    mimeType: 'text/csv',
    buffer: csvBuffer,
  });
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 15_000 });
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Fitted 5 IDPs', { timeout: 30_000 });
  await expect(page.locator('#trajectoryPanel svg.pcn-chart-svg')).toBeVisible();

  const result = await download('#resultList .nd-volume-toggle[data-stage="zscores"] .nd-download-btn');
  const csv = result.bytes.toString('utf8');
  assert.match(csv, /^subject_id,split,age,sex,site,/);
  assert.ok(csv.split('\n').length > 15, 'Expected test subject Z-scores in downloaded CSV');
  return { filename: result.filename, bytes: result.bytes.length };
}
