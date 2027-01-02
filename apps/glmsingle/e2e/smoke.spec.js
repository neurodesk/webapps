import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import {
  createNiftiFromData,
  createNiftiHeaderFromVolume,
  readNifti,
} from '@neurodesk/webapp-components/file-io';
import { selectExample } from '../../../test-utils/load-example.mjs';

const examples = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));
const automation = JSON.parse(readFileSync(new URL('../automation.json', import.meta.url), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('../test/golden-v120.json', import.meta.url), 'utf8'));

function makeGoldenBuffers(tr = golden.tr) {
  const dims3 = golden.dims;
  const [nt1, nt2] = golden.nTimes;
  const hdr1 = createNiftiHeaderFromVolume({
    dims: [4, ...dims3, nt1, 1, 1, 1],
    pixDims: [1, 3, 3, 4, tr, 1, 1, 1],
  });
  const hdr2 = createNiftiHeaderFromVolume({
    dims: [4, ...dims3, nt2, 1, 1, 1],
    pixDims: [1, 3, 3, 4, tr, 1, 1, 1],
  });
  return {
    bold1: Buffer.from(createNiftiFromData(Float32Array.from(golden.run1_int16), hdr1, { dims: [...dims3, nt1], clampCalMax: false })),
    bold2: Buffer.from(createNiftiFromData(Float32Array.from(golden.run2_int16), hdr2, { dims: [...dims3, nt2], clampCalMax: false })),
    events1: Buffer.from(golden.events1_tsv, 'utf8'),
    events2: Buffer.from(golden.events2_tsv, 'utf8'),
  };
}

async function dropFilesOnPage(page, entries) {
  const payload = entries.map((e) => ({
    name: e.name,
    type: e.mimeType || 'application/octet-stream',
    bytes: Array.from(e.buffer),
  }));
  await page.evaluate((files) => {
    const dt = new DataTransfer();
    for (const f of files) {
      dt.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.type }));
    }
    const target = document.querySelector('#viewer') || document.body;
    target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, payload);
}

function makeMaskBuffer() {
  const dims3 = golden.dims;
  const maskData = new Float32Array(dims3[0] * dims3[1] * dims3[2]).fill(1);
  const maskHdr = createNiftiHeaderFromVolume({
    dims: [3, ...dims3, 1, 1, 1, 1],
    pixDims: [1, 3, 3, 4, 0, 1, 1, 1],
  });
  return Buffer.from(createNiftiFromData(maskData, maskHdr, { dims: dims3, clampCalMax: false }));
}

function makeNoTrBoldBuffer() {
  const { bold1 } = makeGoldenBuffers(2.0);
  const buf = Buffer.from(bold1);
  new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setFloat32(92, 0, true);
  return buf;
}

function makeRoiTsv(arr, nt, firstLabel = 'V1_L') {
  const labels = [firstLabel, 'V2_R', 'M1_L', 'FEF_R', 'IPS_L', 'Noise_CSF'];
  const lines = [labels.join('\t')];
  for (let t = 0; t < nt; t++) {
    const row = [];
    for (let v = 0; v < labels.length; v++) row.push(String(arr[t * 64 + v]));
    lines.push(row.join('\t'));
  }
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

test('app boots, is cross-origin isolated, and registers NiiVue viewer in WebMCP', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#viewer')).toBeVisible();
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const res = await globalThis.neurodeskAutomation.dispatch('viewers.list');
        const list = Array.isArray(res) ? res : res?.viewers || [];
        return list.map((v) => v.id);
      }),
    )
    .toContain('image');
});

test('shared app bar owns information actions and theme toggle', async ({ page }) => {
  await page.goto('/');
  const bar = page.locator('.nd-app-bar:visible');
  await expect(bar).toHaveCount(1);
  await expect(page.locator('#controls > #aboutBtn')).toBeHidden();
  await bar.getByRole('button', { name: 'About', exact: true }).click();
  await expect(page.locator('#infoDialog')).toBeVisible();
  await expect(page.locator('#infoDialog').getByRole('heading', { name: `About ${automation.title}`, exact: true })).toBeVisible();
  await page.locator('#infoDialog').getByRole('button', { name: 'Close' }).click();
  await bar.locator('[data-neurodesk-theme-toggle]').click();
  await expect(page.locator('html')).toHaveAttribute('data-neurodesk-theme', 'light');
});

test('dropping ROI TSVs on page runs default ROI mode with non-zero betas, XSS safety, and keyboard focus preservation', async ({ page }) => {
  await page.goto('/');
  const xssLabel = '<img src=x onerror="window.__glmsingleXss=1">';
  const roi1 = makeRoiTsv(golden.run1_int16, golden.nTimes[0], xssLabel);
  const roi2 = makeRoiTsv(golden.run2_int16, golden.nTimes[1], xssLabel);

  // Real page drop of ROI TSVs (must classify as ROI tables rather than failing as binary design matrices)
  await dropFilesOnPage(page, [
    { name: 'roi_run-1.tsv', mimeType: 'text/tab-separated-values', buffer: roi1 },
    { name: 'roi_run-2.tsv', mimeType: 'text/tab-separated-values', buffer: roi2 },
  ]);
  await expect(page.locator('#fileInfo')).toContainText('2 ROI run(s)', { timeout: 15000 });
  await expect(page.locator('#wantGlmDenoise')).not.toBeChecked();

  await page.locator('#eventsInput').setInputFiles([
    { name: 'roi_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: Buffer.from(golden.events1_tsv) },
    { name: 'roi_run-2_events.tsv', mimeType: 'text/tab-separated-values', buffer: Buffer.from(golden.events2_tsv) },
  ]);
  await expect(page.locator('#eventsInfo')).toContainText('2 event/design runs');

  // Run with default ROI settings (no manual n_pcs override) and verify betas are non-zero
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('GLMsingle (TYPED) complete: 48 trials, 0 PCs', { timeout: 60000 });

  await expect(page.locator('#diagnosticsReport')).toBeVisible();
  await expect(page.locator('#diagnosticsReport img')).toHaveCount(0);
  expect(await page.evaluate(() => Boolean(window.__glmsingleXss))).toBe(false);

  // Keyboard Enter on an ROI row selects it and keeps focus on that row (not <body>)
  const secondRow = page.locator('#diagnosticsReport tr[data-roi-index="1"]');
  await secondRow.focus();
  await secondRow.press('Enter');
  await expect(page.locator('#diagnosticsReport tr[data-roi-index="1"]')).toHaveAttribute('aria-pressed', 'true');
  const focusedIndex = await page.evaluate(() => document.activeElement?.getAttribute?.('data-roi-index'));
  expect(focusedIndex).toBe('1');

  const downloadPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="betas"] .nd-download-btn').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('roi_betas_single_trial.tsv');
  const outText = readFileSync(await download.path(), 'utf8');
  expect(outText).toContain('trial\trun\tonset_s\ttrial_type');
  const dataLines = outText.trim().split('\n').slice(1);
  const firstTrialBetas = dataLines[0].split('\t').slice(4).map(Number);
  expect(firstTrialBetas.some((v) => Math.abs(v) > 0.1)).toBe(true);
});

test('subject replacement, malformed events, Undo with mask, TR/stimdur reset, and form validation prevent silent errors', async ({ page }) => {
  await page.goto('/');
  const { bold1, events1 } = makeGoldenBuffers(1.5);
  const maskBuf = makeMaskBuffer();
  const noTrBold = makeNoTrBoldBuffer();
  const badEvents = Buffer.from('onset\tduration\ttrial_type\n\t2\tcondA\n', 'utf8');
  const noDurEvents = Buffer.from(
    golden.events1_tsv
      .split('\n')
      .map((line, i) => {
        if (i === 0 || !line.trim()) return line;
        const parts = line.split('\t');
        parts[1] = 'n/a';
        return parts.join('\t');
      })
      .join('\n'),
    'utf8',
  );
  const roi1 = makeRoiTsv(golden.run1_int16, golden.nTimes[0]);

  // 0. Choosing events before BOLD on a fresh page keeps events even when BOLD arrives via page drop
  await page.locator('#eventsInput').setInputFiles([
    { name: 'sub-A_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: events1 },
  ]);
  await dropFilesOnPage(page, [
    { name: 'sub-A_run-1_bold.nii', mimeType: 'application/octet-stream', buffer: bold1 },
  ]);
  await expect(page.locator('#fileInfo')).toContainText('sub-A_run-1_bold.nii', { timeout: 15000 });
  await expect(page.locator('#eventsInfo')).toContainText('sub-A_run-1_events.tsv');
  await expect(page.locator('#trInput')).toHaveValue('1.5');
  await expect(page.locator('#runButton')).toBeEnabled();

  // 0b. Sidecar JSON RepetitionTime survives Undo after another BOLD drop
  const { bold1: boldTr2 } = makeGoldenBuffers(2.0);
  const sidecarJson = Buffer.from(JSON.stringify({ RepetitionTime: 1.25 }), 'utf8');
  await page.locator('#imageInput').setInputFiles([
    { name: 'sidecar_run-1_bold.nii', mimeType: 'application/octet-stream', buffer: boldTr2 },
    { name: 'sidecar_run-1_bold.json', mimeType: 'application/json', buffer: sidecarJson },
  ]);
  await expect(page.locator('#trInput')).toHaveValue('1.25');
  await dropFilesOnPage(page, [
    { name: 'other_run-1_bold.nii', mimeType: 'application/octet-stream', buffer: bold1 },
  ]);
  await expect(page.locator('#trInput')).toHaveValue('1.5', { timeout: 15000 });
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('#fileInfo')).toContainText('sidecar_run-1_bold.nii', { timeout: 15000 });
  await expect(page.locator('#trInput')).toHaveValue('1.25');

  // Re-load subject A + events + mask for Undo-after-ROI and malformed-events tests
  await page.locator('#imageInput').setInputFiles([
    { name: 'sub-A_run-1_bold.nii', mimeType: 'application/octet-stream', buffer: bold1 },
  ]);
  await page.locator('#eventsInput').setInputFiles([
    { name: 'sub-A_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: events1 },
  ]);
  await page.locator('#maskInput').setInputFiles([
    { name: 'sub-A_mask.nii', mimeType: 'application/octet-stream', buffer: maskBuf },
  ]);
  await expect(page.locator('#maskInfo')).toContainText('sub-A_mask.nii');

  // 1. Drop ROI over NIfTI + events + mask, then click Undo -> NIfTI, events, AND mask must all return!
  await dropFilesOnPage(page, [
    { name: 'roi_run-1.tsv', mimeType: 'text/tab-separated-values', buffer: roi1 },
  ]);
  await expect(page.locator('#fileInfo')).toContainText('1 ROI run(s)', { timeout: 15000 });
  await expect(page.locator('#maskInfo')).toBeHidden();

  const undoAfterRoi = page.getByRole('button', { name: 'Undo' });
  await expect(undoAfterRoi).toBeVisible({ timeout: 5000 });
  await undoAfterRoi.click();
  await expect(page.locator('#fileInfo')).toContainText('sub-A_run-1_bold.nii', { timeout: 15000 });
  await expect(page.locator('#eventsInfo')).toContainText('sub-A_run-1_events.tsv');
  await expect(page.locator('#maskInfo')).toContainText('sub-A_mask.nii');

  // 2. Loading subject B BOLD + malformed events clears subject A events & mask and disables Run
  await dropFilesOnPage(page, [
    { name: 'sub-B_run-1_bold.nii', mimeType: 'application/octet-stream', buffer: noTrBold },
    { name: 'sub-B_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: badEvents },
  ]);
  await expect(page.locator('#fileInfo')).toContainText('sub-B_run-1_bold.nii', { timeout: 15000 });
  await expect(page.locator('#eventsInfo')).toBeHidden();
  await expect(page.locator('#maskInfo')).toBeHidden();
  await expect(page.locator('#runButton')).toBeDisabled();
  // Missing header TR must clear TR field instead of carrying over 1.5 s from subject A
  await expect(page.locator('#trInput')).toHaveValue('');

  // 3. Loading events without positive durations clears Stimdur instead of carrying over old duration
  await page.locator('#eventsInput').setInputFiles([
    { name: 'sub-B_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: noDurEvents },
  ]);
  await expect(page.locator('#stimdurInput')).toHaveValue('');

  // 4. Drop subject C BOLD + events over subject B, then Undo -> restores subject B cleanly
  await page.locator('#imageInput').setInputFiles([
    { name: 'sub-B_run-1_bold.nii', mimeType: 'application/octet-stream', buffer: bold1 },
  ]);
  await expect(page.locator('#eventsInfo')).toBeHidden();
  await dropFilesOnPage(page, [
    { name: 'sub-C_run-1_bold.nii', mimeType: 'application/octet-stream', buffer: bold1 },
    { name: 'sub-C_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: events1 },
  ]);
  await expect(page.locator('#fileInfo')).toContainText('sub-C_run-1_bold.nii', { timeout: 15000 });
  await expect(page.locator('#eventsInfo')).toContainText('sub-C_run-1_events.tsv');

  const undoBtn = page.getByRole('button', { name: 'Undo' });
  await expect(undoBtn).toBeVisible({ timeout: 5000 });
  await undoBtn.click();
  await expect(page.locator('#fileInfo')).toContainText('sub-B_run-1_bold.nii', { timeout: 15000 });
  await expect(page.locator('#eventsInfo')).toBeHidden();
  await expect(page.locator('#runButton')).toBeDisabled();

  // 5. Blank PC stop & invalid PC stop highlight #pcStopInput (not #nPcsInput) and refuse to run
  await page.locator('#eventsInput').setInputFiles([
    { name: 'sub-B_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: events1 },
  ]);
  await page.getByText('Advanced settings', { exact: true }).click();
  await page.locator('#pcStopInput').fill('');
  await page.locator('#runButton').click();
  await expect(page.locator('#pcStopInput')).toHaveAttribute('aria-invalid', 'true');

  await page.locator('#pcStopInput').fill('0.5');
  await page.locator('#runButton').click();
  await expect(page.locator('#pcStopInput')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#nPcsInput')).not.toHaveAttribute('aria-invalid', 'true');
});

test('WebMCP estimate-betas and estimate-roi infer header TR / event durations ignoring form inputs and export verified outputs', async ({ page }) => {
  await page.goto('/');
  // Deliberately poison on-screen form inputs to verify WebMCP ignores them when parameters are omitted
  await page.locator('#trInput').fill('9');
  await page.locator('#stimdurInput').fill('7');

  const { bold1: bold15a, bold2: bold15b, events1, events2 } = makeGoldenBuffers(1.5);
  await page.locator('#neurodesk-input-transfer').setInputFiles([
    { name: 'tr15_run-1_bold.nii', mimeType: 'application/octet-stream', buffer: bold15a },
    { name: 'tr15_run-2_bold.nii', mimeType: 'application/octet-stream', buffer: bold15b },
  ]);
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('adopt', { role: 'bold' }));
  await page.locator('#neurodesk-input-transfer').setInputFiles([
    { name: 'tr15_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: events1 },
    { name: 'tr15_run-2_events.tsv', mimeType: 'text/tab-separated-values', buffer: events2 },
  ]);
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch('adopt', { role: 'events' });
    await globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'estimate-betas',
      parameters: { wantglmdenoise: false, wantfracridge: false },
    });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).state), { timeout: 90000 })
    .toBe('succeeded');
  const inferredReport = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).report);
  expect(inferredReport.provenance.tr).toBe(1.5);
  expect(inferredReport.provenance.stimdur).toBe(2);
  expect(inferredReport.provenance.fracs.length).toBe(20);

  // WebMCP estimate-roi with 6 s events and omitted tr/stimdur must infer stimdur=6 and warn on default TR=2
  const roi1 = makeRoiTsv(golden.run1_int16, golden.nTimes[0]);
  const roi2 = makeRoiTsv(golden.run2_int16, golden.nTimes[1]);
  const setEventDuration = (tsv, dur) =>
    Buffer.from(
      tsv
        .split('\n')
        .map((line, i) => {
          if (i === 0 || !line.trim()) return line;
          const parts = line.split('\t');
          parts[1] = String(dur);
          return parts.join('\t');
        })
        .join('\n'),
      'utf8',
    );
  const events6s1 = setEventDuration(golden.events1_tsv, 6);
  const events6s2 = setEventDuration(golden.events2_tsv, 6);
  await page.locator('#neurodesk-input-transfer').setInputFiles([
    { name: 'roi_run-1.tsv', mimeType: 'text/tab-separated-values', buffer: roi1 },
    { name: 'roi_run-2.tsv', mimeType: 'text/tab-separated-values', buffer: roi2 },
  ]);
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('adopt', { role: 'timeseries' }));
  await page.locator('#neurodesk-input-transfer').setInputFiles([
    { name: 'roi_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: events6s1 },
    { name: 'roi_run-2_events.tsv', mimeType: 'text/tab-separated-values', buffer: events6s2 },
  ]);
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch('adopt', { role: 'events' });
    await globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'estimate-roi',
      parameters: {},
    });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).state), { timeout: 90000 })
    .toBe('succeeded');
  const roiReport = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).report);
  expect(roiReport.provenance.mode).toBe('roi');
  expect(roiReport.provenance.tr).toBe(2);
  expect(roiReport.provenance.stimdur).toBe(6);
  expect(roiReport.provenance.wantglmdenoise).toBe(false);
  expect(roiReport.provenance.warnings.some((w) => /defaulted to 2\.0 s/i.test(w))).toBe(true);

  // Full Type D parity run via WebMCP
  const { bold1, bold2 } = makeGoldenBuffers(2.0);
  await page.locator('#neurodesk-input-transfer').setInputFiles([
    { name: 'agent_run-1_bold.nii', mimeType: 'application/octet-stream', buffer: bold1 },
    { name: 'agent_run-2_bold.nii', mimeType: 'application/octet-stream', buffer: bold2 },
  ]);
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('adopt', { role: 'bold' }));

  await page.locator('#neurodesk-input-transfer').setInputFiles([
    { name: 'agent_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: events1 },
    { name: 'agent_run-2_events.tsv', mimeType: 'text/tab-separated-values', buffer: events2 },
  ]);
  await page.evaluate(async (nPcs) => {
    await globalThis.neurodeskAutomation.dispatch('adopt', { role: 'events' });
    await globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'estimate-betas',
      parameters: { tr: 2.0, stimdur: 2.0, n_pcs: nPcs },
    });
  }, golden.n_pcs);

  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).state), { timeout: 90000 })
    .toBe('succeeded');

  const report = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).report);
  expect(report.provenance.finalModel).toBe('typed');
  expect(report.provenance.pcnum).toBe(golden.ref.pcnum);
  expect(report.provenance.totalTrials).toBe(48);

  const dlPromise = page.waitForEvent('download');
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('download', { artifactId: 'r2' }));
  const dl = await dlPromise;
  expect(dl.suggestedFilename()).toBe('agent_R2.nii');
  const r2Vol = await readNifti(readFileSync(await dl.path()), Float32Array);
  expect(Math.abs(r2Vol.data[0] - golden.ref.typed_R2[0])).toBeLessThan(1e-2);
});

test('example selector handles download failure, retry, and real pinned ds000102 processing', async ({ page }) => {
  test.setTimeout(300000);
  await page.goto('/');
  const firstExample = examples[0];

  // 1. Mock failure across all fetches, verify failure surfaces, then unblock and retry
  let blockNetwork = true;
  await page.route('https://huggingface.co/**', async (route) => {
    if (blockNetwork) {
      await route.abort('failed');
      return;
    }
    await route.continue();
  });

  await page.locator('select[data-neurodesk-example]').selectOption(firstExample.id);
  await expect(page.locator('#exampleControl')).toContainText(/failed|retry|could not/i, { timeout: 30000 });

  blockNetwork = false;
  await page.unroute('https://huggingface.co/**');
  // Retry loading real hosted ds000102 example
  await selectExample(page, firstExample.id);
  await expect(page.locator('#fileInfo')).toContainText('2 BOLD runs', { timeout: 90000 });
  await expect(page.locator('#eventsInfo')).toContainText('2 event/design runs', { timeout: 30000 });
  await expect(page.locator('#runButton')).toBeEnabled();

  // 2. Start run and verify cancel button aborts cleanly
  await page.locator('#runButton').click();
  const cancelBtn = page.locator('#cancelButton');
  await expect(cancelBtn).toBeVisible({ timeout: 15000 });
  await cancelBtn.click();
  await expect(page.locator('#statusText')).toContainText('Cancelled', { timeout: 15000 });
  await expect(page.locator('#runButton')).toBeEnabled();

  // 3. Run full real ds000102 Type A/B/C/D pipeline and verify pcnum = 5 + downloads
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('GLMsingle (TYPED) complete: 48 trials, 5 PCs', {
    timeout: 240000,
  });

  await page.getByRole('button', { name: 'Diagnostics', exact: true }).click();
  await expect(page.locator('#diagnosticsReport')).toBeVisible();
  await expect(page.locator('#diagnosticsReport svg.glmsingle-svg')).toHaveCount(4);

  const dlPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="summary"] .nd-download-btn').click();
  const dl = await dlPromise;
  expect(dl.suggestedFilename()).toContain('_summary.tsv');
  const summaryText = readFileSync(await dl.path(), 'utf8');
  expect(summaryText).toContain('typeD_FITHRF_GLMDENOISE_RR');
});
