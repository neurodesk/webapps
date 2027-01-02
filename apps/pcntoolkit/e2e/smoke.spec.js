import { test, expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

function makeCohortCsv(n = 80, { unseenSite = false, missingSiteForIdp2 = false, tinyScale = false } = {}) {
  const sites = ['SiteA', 'SiteB', 'SiteC'];
  const header = 'sub_id,age,sex,site,idp_a,idp_b';
  const rows = [header];
  for (let i = 0; i < n; i++) {
    const age = 20 + (i % 45);
    const sex = i % 2 === 0 ? 'F' : 'M';
    let site = sites[i % sites.length];
    if (unseenSite && i < 4) site = 'UnseenSite_XYZ';
    const baseA = 2.7 - 0.008 * age + (site === 'SiteA' ? 0.1 : -0.05) + Math.sin(i * 1.3) * 0.05;
    const baseB = tinyScale
      ? (7e-4 - 1.5e-6 * age + Math.cos(i * 1.1) * 2e-5)
      : (4000 - 10 * age + (site === 'SiteC' ? 1200 : 0) + Math.cos(i * 1.1) * 60);
    const valB = (missingSiteForIdp2 && site === 'SiteC') ? '' : String(baseB);
    rows.push(`sub_${i + 1},${age},${sex},${site},${baseA.toFixed(6)},${valB}`);
  }
  return `${rows.join('\n')}\n`;
}

test('loads hosted FCON1000 example, fits BLR normative models, renders views, and downloads artifacts', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto('/');
  await expect(page.locator('#statusText')).toContainText('Drag and drop files');
  await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);

  // Load real hosted pinned FCON1000 example
  await selectExample(page, 'fcon1000-idps', { timeoutMs: 30_000 });
  await expect(page.locator('#fileInfo')).toContainText('fcon1000.csv');
  await expect(page.locator('#runButton')).toBeEnabled();

  // Fit 5 default IDPs
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Fitted 5 IDPs', { timeout: 30_000 });
  await expect(page.locator('#report')).toBeVisible();
  await expect(page.locator('#trajectoryPanel svg.pcn-chart-svg')).toBeVisible();

  // Switch across all 4 viewer tabs
  await page.locator('.nd-view-tab[data-view="distribution"]').click();
  await expect(page.locator('#distributionPanel svg.pcn-chart-svg')).toBeVisible();

  await page.locator('.nd-view-tab[data-view="metrics"]').click();
  await expect(page.locator('#metricsPanel table.nd-data-table tbody tr')).toHaveCount(5);

  await page.locator('.nd-view-tab[data-view="subjects"]').click();
  await expect(page.locator('#subjectsPanel table.nd-data-table tbody tr').first()).toBeVisible();

  // Verify Z-scores CSV download
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#resultList .nd-volume-toggle[data-stage="zscores"] .nd-download-btn').click(),
  ]);
  expect(download.suggestedFilename()).toBe('pcntoolkit-zscores.csv');

  // Verify About dialog opens and closes cleanly
  await page.locator('.nd-app-bar [data-neurodesk-shell-control="about"]').click();
  await expect(page.locator('dialog.nd-dialog[open]')).toBeVisible();
  await page.locator('dialog.nd-dialog[open] .nd-dialog-close').click();

  expect(errors).toEqual([]);
});

test('handles mocked failure/retry, unseen-site rejection clearing old results, per-IDP missing batch, and small-scale precision', async ({ page }) => {
  await page.goto('/');

  // Mock 503 failure first, then succeed on retry
  let failOnce = true;
  await page.route('**/fcon1000.csv', async (route) => {
    if (failOnce) {
      failOnce = false;
      await route.fulfill({ status: 503, body: 'Service Unavailable' });
    } else {
      await route.continue();
    }
  });
  await page.locator('select[data-neurodesk-example]').selectOption('fcon1000-idps');
  await expect(page.locator('#statusText')).toHaveClass(/error/, { timeout: 10_000 });
  await selectExample(page, 'fcon1000-idps', { timeoutMs: 30_000 });
  await expect(page.locator('#fileInfo')).toContainText('fcon1000.csv');

  // Upload clean small-scale cohort and fit -> verify full precision in metrics CSV (M1)
  const trainCsv = makeCohortCsv(60, { tinyScale: true });
  await page.locator('#datasetInput').setInputFiles({
    name: 'train.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(trainCsv),
  });
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Fitted 2 IDPs', { timeout: 20_000 });

  const [metricsDl] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
  ]);
  const metricsPath = await metricsDl.path();
  const { readFileSync } = await import('node:fs');
  const metricsText = readFileSync(metricsPath, 'utf8');
  const lines = metricsText.trim().split('\n');
  const headers = lines[0].split(',');
  const rmseIdx = headers.indexOf('RMSE');
  const idpBRow = lines.find((l) => l.startsWith('idp_b,'));
  expect(idpBRow).toBeTruthy();
  const idpBRmseStr = idpBRow.split(',')[rmseIdx];
  // Small-scale idp_b (~7e-4, RMSE ~1e-5) must keep >6 significant digits (would be 0.000017 with toFixed(6))
  expect(Number(idpBRmseStr)).toBeGreaterThan(0);
  expect(Number(idpBRmseStr)).toBeLessThan(1e-4);
  expect(idpBRmseStr.replace(/^0\.0*/, '').length).toBeGreaterThanOrEqual(6);

  // Now upload a separate test table with an unseen site -> old downloads MUST be cleared (H4)
  await page.locator('#testFileSection summary').click();
  await page.locator('#testDatasetInput').setInputFiles({
    name: 'test_unseen.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(makeCohortCsv(20, { unseenSite: true, tinyScale: true })),
  });
  await page.locator('#runButton').click();
  await expect(page.locator('#modelMessage')).toContainText('UnseenSite_XYZ', { timeout: 15_000 });
  await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);

  // Enabling exclude-unseen succeeds
  await page.locator('#excludeUnseenCheck').check();
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Fitted 2 IDPs', { timeout: 20_000 });

  // Per-IDP missing batch level check (H3): train has SiteC missing for idp_b, test has SiteC
  await page.locator('#excludeUnseenCheck').uncheck();
  await page.locator('#datasetInput').setInputFiles({
    name: 'train_missing_site.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(makeCohortCsv(60, { missingSiteForIdp2: true })),
  });
  await page.locator('#testDatasetInput').setInputFiles({
    name: 'test_all_sites.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(makeCohortCsv(24, { missingSiteForIdp2: false })),
  });
  await page.locator('#runButton').click();
  // Only idp_a should be fitted; idp_b must be skipped cleanly instead of producing false extreme Z-scores
  await expect(page.locator('#statusText')).toContainText('Fitted 1 IDP', { timeout: 20_000 });
});

test('WebMCP automation honors parameters and cancels cleanly on AbortSignal (B1, B2)', async ({ page }) => {
  await page.goto('/');
  const csv = makeCohortCsv(70);

  const result = await page.evaluate(async (csvText) => {
    const api = globalThis.neurodeskAutomation;
    if (!api) throw new Error('neurodeskAutomation not registered');
    const file = new File([csvText], 'auto.csv', { type: 'text/csv' });
    await api.adopt('dataset', [file]);

    // B1: custom parameters must be applied and reported accurately
    await api.dispatch('start', {
      operation: 'fit-normative-model',
      parameters: { basisType: 'linear', warpName: 'WarpSinhArcsinh', optimizer: 'nelder-mead' },
    });
    let out = await api.dispatch('snapshot', {});
    for (let i = 0; i < 100 && out.state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      out = await api.dispatch('snapshot', {});
    }

    // B2: cancelling mid-fit (after first IDP completes) must terminate the worker and stop remaining IDPs
    const wideHeaders = ['sub_id', 'age', 'sex', 'site', 'idp_1', 'idp_2', 'idp_3', 'idp_4', 'idp_5'];
    const wideRows = [wideHeaders.join(',')];
    for (let i = 0; i < 400; i++) {
      const age = 20 + (i % 50);
      const sex = i % 2 === 0 ? 'F' : 'M';
      const site = ['SiteA', 'SiteB', 'SiteC'][i % 3];
      const base = 2.5 - 0.007 * age + Math.sin(i * 1.3) * 0.08;
      wideRows.push(`s_${i},${age},${sex},${site},${base.toFixed(5)},${(base + 0.1).toFixed(5)},${(base + 0.2).toFixed(5)},${(base + 0.3).toFixed(5)},${(base + 0.4).toFixed(5)}`);
    }
    const wideFile = new File([`${wideRows.join('\n')}\n`], 'auto_wide.csv', { type: 'text/csv' });
    await api.adopt('dataset', [wideFile]);
    await api.dispatch('start', {
      operation: 'fit-normative-model',
      parameters: { basisType: 'bspline', warpName: 'WarpSinhArcsinh', optimizer: 'l-bfgs-b' },
    });
    // Wait until worker has actually started fitting (status shows Fitting or Fitted 1/)
    for (let i = 0; i < 80; i++) {
      const txt = document.getElementById('statusText')?.textContent ?? '';
      if (txt.includes('Fitted 1/') || txt.includes('Fitting 5')) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const cancelRes = await api.dispatch('cancel', {});
    await new Promise((r) => setTimeout(r, 350));
    const snapAfter = await api.dispatch('snapshot', {});
    const statusAfterCancel = document.getElementById('statusText')?.textContent ?? '';

    return {
      runState: out.state,
      provenance: out.provenance ?? out.report?.provenance ?? null,
      artifactRoles: Array.isArray(out.report?.artifacts)
        ? out.report.artifacts.map((a) => a.role)
        : Object.keys(out.report?.artifacts ?? out.artifacts ?? {}),
      cancelled: Boolean(cancelRes?.cancelled && snapAfter?.state === 'cancelled'),
      runningAfterCancel: api.running(),
      statusAfterCancel,
    };
  }, csv);

  expect(result.runState).toBe('succeeded');
  expect(result.provenance.basisType).toBe('linear');
  expect(result.provenance.warpName).toBe('WarpSinhArcsinh');
  expect(result.provenance.optimizer).toBe('nelder-mead');
  expect(result.provenance.method).toBe('warped-blr');
  expect(result.artifactRoles).toEqual(['zscores', 'metrics', 'centiles', 'model']);
  expect(result.cancelled).toBe(true);
  expect(result.runningAfterCancel).toBe(false);
  expect(result.statusAfterCancel).not.toContain('Fitted 5 IDPs');
});
