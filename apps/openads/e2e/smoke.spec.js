import { test, expect } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  OPENADS_LIMITATION_NOTICE,
  applyDwiAdcPlan,
  loadNifti4DBytes,
  loadNiftiBytes,
  planDwiAdcSelection,
} from '@neurodesk/openads';
import { resolveCliDwiAdc } from '../../../packages/openads/src/node.js';
import { selectExample } from '../../../test-utils/load-example.mjs';

const examples = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

// These runs deliberately stop at validation, a mock error, or brain extraction on constant data.
// Starting only queues the operation. The previous log and enabled Run button can still be visible.
async function waitForFailedRun(page, runId) {
  await expect.poll(() => page.evaluate(async (id) => {
    const snapshot = await window.neurodeskAutomation.dispatch('snapshot', { runId: id });
    return snapshot.state;
  }, runId), { timeout: 15_000 }).toBe('failed');
}

async function analyzeUntilFailure(page, parameters = {}) {
  const { runId } = await page.evaluate((params) =>
    window.neurodeskAutomation.dispatch('start', { operation: 'analyze', parameters: params }), parameters);
  await waitForFailedRun(page, runId);
}

test('app boots with shared bar, dialogs, theme switch and cross-origin isolation', async ({ page }) => {
  await page.goto('./');
  await expect(page.locator('#viewer')).toBeVisible();
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);

  const bar = page.locator('.nd-app-bar:visible');
  await expect(bar).toHaveCount(1);
  await bar.getByRole('button', { name: 'About', exact: true }).click();
  await expect(page.locator('dialog[open]')).toContainText('Faria Lab');
  await expect(page.locator('dialog[open]')).toContainText('Johns Hopkins University');
  await expect(page.locator('dialog[open]')).toContainText('JHU Non-Profit Research');
  await page.locator('dialog[open]').getByRole('button', { name: 'Close', exact: true }).click();

  await bar.getByRole('button', { name: 'Cite', exact: true }).click();
  await expect(page.locator('dialog[open]').last()).toContainText('Automatic comprehensive radiological reports');
  await expect(page.locator('dialog[open]').last()).toContainText('Automatic comprehensive ASPECTS reports');
  await expect(page.locator('dialog[open]').last()).toContainText('StrokeFAIR');
  await page.locator('dialog[open]').last().getByRole('button', { name: 'Close', exact: true }).click();

  await bar.getByRole('button', { name: 'Privacy', exact: true }).click();
  await expect(page.locator('dialog[open]').last()).toContainText('never uploaded');
  await page.locator('dialog[open]').last().getByRole('button', { name: 'Close', exact: true }).click();

  await bar.locator('[data-neurodesk-theme-toggle]').click();
  await expect(page.locator('html')).toHaveAttribute('data-neurodesk-theme', 'light');
});

test('example selector loads StrokeFAIR MNI case, runs reporting + TreeSHAP + StrokeView UMAP, and handles download', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('./');
  const select = page.locator('select[data-neurodesk-example]');
  await expect(select).toBeVisible();
  await selectExample(page, 'strokefair-sub-02e8eb42-mni');
  expect(await page.locator('#imageInput').evaluate((el) => el.value)).toBe('');
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 15_000 });

  await page.locator('#runButton').click();
  await expect(page.locator('#reportView')).toBeVisible({ timeout: 120_000 });
  await expect(page.locator('#resultLimitationNotice')).toBeVisible();
  await expect(page.locator('#resultLimitationNotice')).toHaveText(OPENADS_LIMITATION_NOTICE);
  await expect(page.locator('#reportView')).toContainText(OPENADS_LIMITATION_NOTICE);
  await expect(page.locator('#reportView')).toContainText('Automatic Radiological Report');
  await expect(page.locator('#reportView')).not.toContainText('[object Object]');
  await expect(page.locator('#reportView')).toContainText('103.99 mL');
  await expect(page.locator('#reportView')).toContainText('MNI152');
  await expect(page.locator('#reportView')).toContainText('Faria Lab');
  await expect(page.locator('#reportView')).toContainText('JHU Non-Profit Research Software License');
  await expect(page.locator('#reportView')).toContainText('MCA ASPECTS');

  // Switch to TreeSHAP tab
  await page.locator('#reportView').getByRole('button', { name: 'Atlases & TreeSHAP' }).click();
  await expect(page.locator('#reportView')).toContainText('TreeSHAP feature attributions');
  await expect(page.locator('#reportView')).toContainText('aa-shap QFV models');
  await expect(page.locator('.openads-bar-track').first()).toBeVisible();

  // Switch to StrokeView cohort UMAP tab
  await page.locator('#reportView').getByRole('button', { name: 'StrokeView cohort (UMAP)' }).click();
  await expect(page.locator('.openads-umap-svg')).toBeVisible();
  await expect(page.locator('#reportView')).toContainText('Clinical phenotype');

  // Verify download of the generated MNI stroke mask and inspect its NIfTI-1 header
  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#resultList .nd-volume-toggle[data-stage="stroke_mni"] .nd-download-btn').click(),
  ]);
  expect(dl.suggestedFilename()).toBe('sub-02e8eb42_stroke-mask_space-MNI152.nii.gz');
  const dlPath = await dl.path();
  const gz = readFileSync(dlPath);
  expect(gz[0]).toBe(0x1f);
  expect(gz[1]).toBe(0x8b);
  const raw = gunzipSync(gz);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  expect(view.getInt32(0, true)).toBe(348);
  expect([view.getInt16(42, true), view.getInt16(44, true), view.getInt16(46, true)]).toEqual([182, 218, 182]);

  // Verify mask editor opens via start(), paints voxels, applies edits, and feeds the edited mask into re-runs
  const beforeStatus = await page.locator('#statusText').textContent();
  const beforeMatch = beforeStatus?.match(/—\s*([\d.]+)\s*mL/);
  expect(beforeMatch).not.toBeNull();
  const beforeMl = Number(beforeMatch[1]);

  await page.locator('#resultList .nd-volume-toggle[data-stage="stroke_mni"] .nd-edit-btn').click();
  const editor = page.locator('nd-mask-editor');
  await expect(editor).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Axial', exact: true }).click();
  await editor.getByRole('button', { name: 'Draw', exact: true }).click();
  const box = await page.locator('#gl1').boundingBox();
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.3, y);
  await page.mouse.down();
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(box.x + box.width * (0.3 + 0.03 * step), y);
  }
  await page.mouse.up();
  await editor.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(editor).toBeHidden({ timeout: 20_000 });
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="stroke_mni"]')).toContainText('(edited)');
  await expect(page.locator('#maskSelect option:checked')).toContainText('sub-02e8eb42_stroke-mask_space-MNI152');
  await expect(page.locator('.openads-edit-note')).toHaveCount(1);
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(/Done in /, { timeout: 120_000 });
  await expect(page.locator('.openads-edit-note')).toHaveCount(0);
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="stroke_mni"]')).not.toContainText('(edited)');
  const afterStatus = await page.locator('#statusText').textContent();
  const afterMatch = afterStatus?.match(/—\s*([\d.]+)\s*mL/);
  expect(afterMatch).not.toBeNull();
  expect(Number(afterMatch[1])).toBeGreaterThan(beforeMl);
});

test('page drop via the shared shell loads and classifies a dropped NIfTI file', async ({ page }) => {
  await page.goto('./');
  // The shell imports the drop handler asynchronously after navigation.
  await expect(page.locator('html')).toHaveAttribute('data-nd-page-drop');
  await page.evaluate(() => {
    const buf = new ArrayBuffer(352 + 8 * 4);
    const view = new DataView(buf);
    view.setInt32(0, 348, true);
    view.setInt16(40, 3, true);
    view.setInt16(42, 2, true);
    view.setInt16(44, 2, true);
    view.setInt16(46, 2, true);
    view.setInt16(70, 16, true);
    view.setInt16(72, 32, true);
    view.setFloat32(80, 1, true);
    view.setFloat32(84, 1, true);
    view.setFloat32(88, 1, true);
    view.setFloat32(108, 352, true);
    view.setFloat32(112, 1, true);
    view.setInt16(254, 1, true);
    view.setFloat32(280, 1, true);
    view.setFloat32(300, 1, true);
    view.setFloat32(320, 1, true);
    new Uint8Array(buf, 344, 4).set([0x6e, 0x2b, 0x31, 0x00]);
    const file = new File([buf], 'sub-drop_stroke_space-MNI152.nii', { type: 'application/octet-stream' });
    const dt = new DataTransfer();
    dt.items.add(file);
    window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator('#maskSelect')).toHaveValue('0', { timeout: 10_000 });
  await expect(page.locator('#runButton')).toBeEnabled();
});

test('example loading handles failure and retry cleanly', async ({ page }) => {
  test.setTimeout(120_000);
  let failing = true;
  let failures = 0;
  await page.route(examples[0].files[0].url, (route) => {
    if (failing) {
      failures++;
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fallback();
  });
  await page.goto('./');
  const select = page.locator('select[data-neurodesk-example]');
  await select.selectOption('strokefair-sub-02e8eb42-mni');
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'error', { timeout: 30_000 });
  await expect(page.locator('#runButton')).toBeDisabled();
  expect(failures).toBeGreaterThan(0);

  failing = false;
  await selectExample(page, 'strokefair-sub-02e8eb42-mni');
  await expect(page.locator('#runButton')).toBeEnabled();
});

test('cancelling an active analysis stops the worker and restores controls', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('./');
  await selectExample(page, 'strokefair-sub-02e8eb42-mni');
  expect(await page.locator('#imageInput').evaluate((el) => el.value)).toBe('');
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 15_000 });

  await page.locator('#runButton').click();
  await expect(page.locator('#cancelButton')).toBeVisible({ timeout: 15_000 });
  await page.locator('#cancelButton').click();
  await expect(page.locator('#cancelButton')).toBeHidden({ timeout: 15_000 });
  await expect(page.locator('#statusText')).toContainText('Cancelled');
  await expect(page.locator('#runButton')).toBeEnabled();
});

test('b-value UI requires known b-value, uses visible fields as single source of truth, ignores unrelated sidecars and .bvec, and handles 4D automation', async ({ page }) => {
  await page.goto('./');
  const makeMiniNii = (name, vals) => {
    const frames = Array.isArray(vals) ? vals : [vals];
    const nt = frames.length;
    const buf = Buffer.alloc(352 + 8 * nt * 4);
    buf.writeInt32LE(348, 0);
    buf.writeInt16LE(nt > 1 ? 4 : 3, 40);
    buf.writeInt16LE(2, 42);
    buf.writeInt16LE(2, 44);
    buf.writeInt16LE(2, 46);
    buf.writeInt16LE(nt, 48);
    buf.writeInt16LE(16, 70);
    buf.writeInt16LE(32, 72);
    buf.writeFloatLE(1, 80);
    buf.writeFloatLE(1, 84);
    buf.writeFloatLE(1, 88);
    buf.writeFloatLE(1, 92);
    buf.writeFloatLE(352, 108);
    buf.writeFloatLE(1, 112);
    buf.writeUInt8(2, 123);
    buf.writeInt16LE(1, 254);
    buf.writeFloatLE(1, 280);
    buf.writeFloatLE(1, 300);
    buf.writeFloatLE(1, 320);
    buf.write('n+1\0', 344, 'latin1');
    for (let t = 0; t < nt; t++) {
      for (let i = 0; i < 8; i++) buf.writeFloatLE(frames[t], 352 + (t * 8 + i) * 4);
    }
    return { name, mimeType: 'application/octet-stream', buffer: buf };
  };

  // 1. Separate DWI + b0 without sidecar: blank b-value, low b assumed 0, Run refuses, and step="any" validates 800/1000.
  await page.locator('#imageInput').setInputFiles([
    makeMiniNii('sub-btest_dwi.nii', 200),
    makeMiniNii('sub-btest_b0.nii', 800),
  ]);
  await expect(page.locator('#bValueFields')).toBeVisible();
  await expect(page.locator('#bValue')).toHaveValue('');
  await expect(page.locator('#b0Value')).toHaveValue('0');
  await expect(page.locator('#b0ValueSource')).toContainText('assumed 0');
  await expect(page.locator('#bValue')).toHaveAttribute('step', 'any');
  await expect(page.locator('#b0Value')).toHaveAttribute('step', 'any');
  await page.locator('#bValue').fill('800');
  expect(await page.locator('#bValue').evaluate((el) => el.checkValidity())).toBe(true);
  await page.locator('#bValue').fill('1000');
  expect(await page.locator('#bValue').evaluate((el) => el.checkValidity())).toBe(true);
  await page.locator('#bValue').fill('');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(/without a known diffusion b-value/i);

  // 2. A -> B selection change clears scan A's b-value and sidecar; never leaks A's value to B.
  await page.locator('#imageInput').setInputFiles([
    makeMiniNii('scanA_dwi.nii', 200),
    { name: 'scanA_dwi.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ DiffusionBValue: 800 })) },
    makeMiniNii('scanB_dwi.nii', 200),
    makeMiniNii('scanA_b0.nii', 800),
  ]);
  await expect(page.locator('#bValue')).toHaveValue('800');
  await expect(page.locator('#bValueSource')).toContainText('scanA_dwi.json');
  await page.locator('#dwiSelect').selectOption({ label: 'scanB_dwi.nii' });
  await expect(page.locator('#bValue')).toHaveValue('');
  await expect(page.locator('#bValueSource')).toBeHidden();
  await expect(page.locator('#b0Value')).toHaveValue('0');
  await expect(page.locator('#b0ValueSource')).toContainText('assumed 0');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(/without a known diffusion b-value/i);

  // 3. Unrelated lone sidecar is ignored (exact stem matching only).
  await page.locator('#imageInput').setInputFiles([
    makeMiniNii('case_dwi.nii', 200),
    makeMiniNii('case_b0.nii', 800),
    { name: 'unrelated.bval', mimeType: 'text/plain', buffer: Buffer.from('800\n') },
  ]);
  await expect(page.locator('#bValue')).toHaveValue('');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(/without a known diffusion b-value/i);

  // 4. .bvec listed before .nii is never offered in image dropdowns or selected as DWI; .bval/.json excluded from image selects.
  await page.locator('#imageInput').setInputFiles([
    { name: 'scan_dwi.bvec', mimeType: 'text/plain', buffer: Buffer.from('0 1 0\n') },
    makeMiniNii('scan_dwi.nii', 200),
    { name: 'scan_dwi.bval', mimeType: 'text/plain', buffer: Buffer.from('800\n') },
    makeMiniNii('scan_b0.nii', 800),
    { name: 'scan_b0.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ DiffusionBValue: 50 })) },
  ]);
  await expect(page.locator('#dwiSelect option:checked')).toHaveText('scan_dwi.nii');
  const dwiOptions = await page.locator('#dwiSelect option').allTextContents();
  expect(dwiOptions.some((t) => /\.(bval|bvec|json)$/i.test(t))).toBe(false);
  await expect(page.locator('#bValue')).toHaveValue('800');
  await expect(page.locator('#bValueSource')).toContainText('scan_dwi.bval');
  await expect(page.locator('#b0Value')).toHaveValue('50');
  await expect(page.locator('#b0ValueSource')).toContainText('scan_b0.json');

  // 5. Multi-value low-b JSON [50, 100] is refused (never silently coerced to 0), and explicit entry overrides it.
  await page.locator('#imageInput').setInputFiles([
    makeMiniNii('sub-low_dwi.nii', 200),
    { name: 'sub-low_dwi.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ DiffusionBValue: 800 })) },
    makeMiniNii('sub-low_b0.nii', 800),
    { name: 'sub-low_b0.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ DiffusionBValues: [50, 100] })) },
  ]);
  await expect(page.locator('#b0Value')).toHaveValue('');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(/2 b-values for a 3D image/i);
  await page.locator('#b0Value').fill('50');
  await expect(page.locator('#b0ValueSource')).toContainText('entered');

  // 6. 3D DWI + supplied ADC next to a 0 800 800 .bval hides b-value fields with no error.
  await page.locator('#imageInput').setInputFiles([
    makeMiniNii('sub-adc_dwi.nii', 200),
    { name: 'sub-adc_dwi.bval', mimeType: 'text/plain', buffer: Buffer.from('0 800 800\n') },
    makeMiniNii('sub-adc_adc.nii', 0.0008),
  ]);
  await expect(page.locator('#bValueFields')).toBeHidden();

  // 7. 4D DWI with 100 / 800 / 1800 .bval resolves 1800 and 100 (delta 1700), updates shell hint when edited,
  //    and automation passes explicit sidecars (even with different names) without overwriting fields.
  const dwi4d = makeMiniNii('raw_dwi.nii', [800, 450, 240]);
  const bval4d = { name: 'raw_dwi.bval', mimeType: 'text/plain', buffer: Buffer.from('100 800 1800\n') };
  await page.locator('#imageInput').setInputFiles([dwi4d, bval4d]);
  await expect(page.locator('#bValue')).toHaveValue('1800');
  await expect(page.locator('#b0Value')).toHaveValue('100');
  await expect(page.locator('#bValueSource')).toContainText('raw_dwi.bval');
  await expect(page.locator('#b0ValueSource')).toContainText('raw_dwi.bval');
  await expect(page.locator('#bValueHint')).toContainText('b=100, b=1800');
  await expect(page.locator('#bValueHint')).toContainText('1700');
  // Live shell hint reflects the shells really used when the user selects another shell (800).
  await page.locator('#bValue').fill('800');
  await expect(page.locator('#bValueHint')).toContainText('b=100, b=800');
  await expect(page.locator('#bValueHint')).toContainText('700');

  // Verify automation honors explicit sidecar role regardless of filename and leaves omitted bValue/b0Value null so worker resolves 1800/100.
  const workerPayload = await page.evaluate(async ({ dwiBytes, bvalText }) => {
    let captured = null;
    let done;
    const waitCaptured = new Promise((res) => { done = res; });
    const OrigWorker = window.Worker;
    window.Worker = class MockWorker {
      postMessage(msg) {
        captured = msg;
        done(msg);
        setTimeout(() => this.onmessage?.({ data: { type: 'error', message: 'mock-stop' } }), 0);
      }
      terminate() {}
    };
    try {
      const fDwi = new File([new Uint8Array(dwiBytes)], 'raw_dwi.nii', { type: 'application/octet-stream' });
      const fBval = new File([bvalText], 'custom_shells.bval', { type: 'text/plain' });
      await window.neurodeskAutomation.adopt('dwi', [fDwi]);
      await window.neurodeskAutomation.adopt('bval', [fBval]);
      const { runId } = await window.neurodeskAutomation.dispatch('start', { operation: 'analyze', parameters: {} });
      await Promise.race([waitCaptured, new Promise((_, rej) => setTimeout(() => rej(new Error('worker not invoked')), 5000))]);
      return {
        runId,
        subjectId: captured?.subjectId,
        bvalName: captured?.files?.bval?.name ?? null,
        adcPlanArgs: captured?.adcPlanArgs ?? null,
        highVal: document.getElementById('bValue').value,
        lowVal: document.getElementById('b0Value').value,
      };
    } finally {
      window.Worker = OrigWorker;
    }
  }, { dwiBytes: Array.from(dwi4d.buffer), bvalText: '100 800 1800\n' });
  await waitForFailedRun(page, workerPayload.runId);
  expect(workerPayload).toMatchObject({
    subjectId: 'raw_dwi',
    bvalName: 'custom_shells.bval',
    highVal: '1800',
    lowVal: '100',
    adcPlanArgs: { enteredBHigh: null, enteredBLow: null },
  });

  // 8. Finding 3 in browser: cross-folder sidecar, case-only stem mismatch, and duplicate b0.json (never assumed 0).
  const makeDrop = async (specs) => {
    await page.evaluate((items) => {
      const dt = new DataTransfer();
      for (const item of items) {
        const f = new File([new Uint8Array(item.bytes)], item.name, { type: item.type || 'application/octet-stream' });
        if (item.relPath) Object.defineProperty(f, 'webkitRelativePath', { value: item.relPath });
        dt.items.add(f);
      }
      const input = document.getElementById('imageInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, specs);
  };
  const dwiMini = makeMiniNii('scan_dwi.nii', 200);
  const b0Mini = makeMiniNii('scan_b0.nii', 800);
  await makeDrop([
    { name: 'scan_dwi.bval', relPath: 'A/scan_dwi.bval', bytes: Array.from(Buffer.from('1500\n')), type: 'text/plain' },
    { name: 'scan_dwi.nii', relPath: 'B/scan_dwi.nii', bytes: Array.from(dwiMini.buffer) },
    { name: 'scan_b0.nii', relPath: 'B/scan_b0.nii', bytes: Array.from(b0Mini.buffer) },
  ]);
  await expect(page.locator('#bValue')).toHaveValue('');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(/without a known diffusion b-value/i);

  await makeDrop([
    { name: 'B_dwi.bval', bytes: Array.from(Buffer.from('1600\n')), type: 'text/plain' },
    { name: 'b_dwi.nii', bytes: Array.from(dwiMini.buffer) },
    { name: 'low_b0.nii', bytes: Array.from(b0Mini.buffer) },
  ]);
  await expect(page.locator('#bValue')).toHaveValue('');

  await makeDrop([
    { name: 'dup_dwi.nii', bytes: Array.from(dwiMini.buffer) },
    { name: 'dup_dwi.json', bytes: Array.from(Buffer.from('{"DiffusionBValue":800}')), type: 'application/json' },
    { name: 'dup_b0.nii', bytes: Array.from(b0Mini.buffer) },
    { name: 'dup_b0.json', bytes: Array.from(Buffer.from('{"DiffusionBValue":50}')), type: 'application/json' },
    { name: 'dup_b0.json', bytes: Array.from(Buffer.from('{"DiffusionBValue":100}')), type: 'application/json' },
  ]);
  await expect(page.locator('#bValue')).toHaveValue('800');
  await expect(page.locator('#b0Value')).toHaveValue('');
  await expect(page.locator('#b0ValueSource')).toBeHidden();
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(/Multiple \.json sidecars/i);

  // 9. Changing PWI role does NOT reset b-values; subjectId comes from selected DWI.
  const pwiMini = makeMiniNii('extra_pwi.nii', [100, 100]);
  await page.locator('#imageInput').setInputFiles([
    makeMiniNii('sub-first_b0.nii', 800),
    makeMiniNii('sub-chosen_dwi.nii', 200),
    pwiMini,
  ]);
  await page.locator('#bValue').fill('1100');
  await page.locator('#b0Value').fill('50');
  await page.locator('#pwiSelect').selectOption('');
  await expect(page.locator('#bValue')).toHaveValue('1100');
  await expect(page.locator('#b0Value')).toHaveValue('50');

  // 10. Finding 4: delayed sidecar read never overwrites typed values, either before Run or after Run is clicked.
  const raceResult = await page.evaluate(async ({ dwiBytes, b0Bytes }) => {
    let releaseRead = null;
    // Wait for the app itself, not for a fixed time: slow runners start the read late.
    const until = async (ready, what) => {
      const end = performance.now() + 5000;
      while (!ready()) {
        if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    const origText = Blob.prototype.text;
    Blob.prototype.text = function patchedText() {
      if (this instanceof File && this.name === 'slow_dwi.json') {
        return new Promise((res) => { releaseRead = () => res('{"DiffusionBValue":800}'); });
      }
      return origText.call(this);
    };
    const OrigWorker = window.Worker;
    let capturedAfterRun = null;
    let workerDone = null;
    window.Worker = class MockWorker {
      postMessage(msg) {
        capturedAfterRun = msg;
        workerDone?.(msg);
        setTimeout(() => this.onmessage?.({ data: { type: 'error', message: 'mock-stop' } }), 0);
      }
      terminate() {}
    };
    try {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(dwiBytes)], 'plain_dwi.nii'));
      dt.items.add(new File([new Uint8Array(dwiBytes)], 'slow_dwi.nii'));
      dt.items.add(new File(['{"DiffusionBValue":800}'], 'slow_dwi.json', { type: 'application/json' }));
      dt.items.add(new File([new Uint8Array(b0Bytes)], 'slow_b0.nii'));
      const input = document.getElementById('imageInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      const dwiSel = document.getElementById('dwiSelect');
      await until(() => !dwiSel.disabled && Array.from(dwiSel.options).some((o) => o.text === 'slow_dwi.nii'), 'the image list');

      // Case A: delayed read finishes after user types before Run.
      const slowOpt = Array.from(dwiSel.options).find((o) => o.text === 'slow_dwi.nii');
      const plainOpt = Array.from(dwiSel.options).find((o) => o.text === 'plain_dwi.nii');
      dwiSel.value = slowOpt.value;
      dwiSel.dispatchEvent(new Event('change', { bubbles: true }));
      await until(() => releaseRead, 'the first sidecar read');
      const bIn = document.getElementById('bValue');
      const b0In = document.getElementById('b0Value');
      bIn.value = '1800';
      bIn.dispatchEvent(new Event('input', { bubbles: true }));
      b0In.value = '100';
      b0In.dispatchEvent(new Event('input', { bubbles: true }));
      releaseRead();
      await new Promise((r) => setTimeout(r, 40));
      const beforeRunVals = [bIn.value, b0In.value];

      // Case B: delayed read finishes AFTER Run is clicked while user already typed 1800/100.
      dwiSel.value = plainOpt.value;
      dwiSel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
      releaseRead = null;
      dwiSel.value = slowOpt.value;
      dwiSel.dispatchEvent(new Event('change', { bubbles: true }));
      await until(() => releaseRead, 'the second sidecar read');
      bIn.value = '1800';
      bIn.dispatchEvent(new Event('input', { bubbles: true }));
      b0In.value = '100';
      b0In.dispatchEvent(new Event('input', { bubbles: true }));
      const waitWorker = new Promise((res) => { workerDone = res; });
      document.getElementById('runButton').click();
      await new Promise((r) => setTimeout(r, 30));
      releaseRead();
      await Promise.race([waitWorker, new Promise((_, rej) => setTimeout(() => rej(new Error('worker timeout')), 4000))]);
      return {
        beforeRunVals,
        afterRunVals: [bIn.value, b0In.value],
        sentHigh: capturedAfterRun?.adcPlanArgs?.enteredBHigh,
        sentLow: capturedAfterRun?.adcPlanArgs?.enteredBLow,
        subjectId: capturedAfterRun?.subjectId,
      };
    } finally {
      Blob.prototype.text = origText;
      window.Worker = OrigWorker;
    }
  }, { dwiBytes: Array.from(dwiMini.buffer), b0Bytes: Array.from(b0Mini.buffer) });
  expect(raceResult).toEqual({
    beforeRunVals: ['1800', '100'],
    afterRunVals: ['1800', '100'],
    sentHigh: '1800',
    sentLow: '100',
    subjectId: 'slow_dwi',
  });
});

test('folder drop via shared drop handler, automation with ADC+bValue and non-standard bval names, 4D+scalar JSON, and browser-to-worker vs CLI parity', async ({ page }) => {
  await page.goto('./');
  const makeMiniNii = (name, vals) => {
    const frames = Array.isArray(vals) ? vals : [vals];
    const nt = frames.length;
    const buf = Buffer.alloc(352 + 8 * nt * 4);
    buf.writeInt32LE(348, 0);
    buf.writeInt16LE(nt > 1 ? 4 : 3, 40);
    buf.writeInt16LE(2, 42);
    buf.writeInt16LE(2, 44);
    buf.writeInt16LE(2, 46);
    buf.writeInt16LE(nt, 48);
    buf.writeInt16LE(16, 70);
    buf.writeInt16LE(32, 72);
    for (const off of [76, 80, 84, 88, 92, 112, 280, 300, 320]) buf.writeFloatLE(1, off);
    buf.writeFloatLE(352, 108);
    buf.writeUInt8(2, 123);
    buf.writeInt16LE(1, 254);
    buf.write('n+1\0', 344, 'latin1');
    for (let t = 0; t < nt; t++) {
      for (let i = 0; i < 8; i++) buf.writeFloatLE(frames[t], 352 + (t * 8 + i) * 4);
    }
    return { name, mimeType: 'application/octet-stream', buffer: buf };
  };

  // 1. Real folder drop of two sessions through the shared drop handler (sets _webkitRelativePath):
  //    sessionB/scan_dwi.bval must NOT be used for sessionA/scan_dwi.nii.
  const dwi3d = makeMiniNii('scan_dwi.nii', 200);
  const b03d = makeMiniNii('scan_b0.nii', 800);
  await page.evaluate(({ dwiBytes, b0Bytes }) => {
    const img = new File([new Uint8Array(dwiBytes)], 'scan_dwi.nii');
    const low = new File([new Uint8Array(b0Bytes)], 'scan_b0.nii');
    const meta = new File(['1700\n'], 'scan_dwi.bval', { type: 'text/plain' });
    const child = (f) => ({ name: f.name, isFile: true, isDirectory: false, file: (done) => done(f) });
    const dir = (name, list) => ({
      name,
      isFile: false,
      isDirectory: true,
      createReader: () => {
        let first = true;
        return {
          readEntries: (done) => {
            const out = first ? list.map(child) : [];
            first = false;
            done(out);
          },
        };
      },
    });
    const items = [dir('sessionA', [img, low]), dir('sessionB', [meta])].map((entry) => ({
      kind: 'file',
      webkitGetAsEntry: () => entry,
    }));
    const ev = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], items, files: [] } });
    window.dispatchEvent(ev);
  }, { dwiBytes: Array.from(dwi3d.buffer), b0Bytes: Array.from(b03d.buffer) });
  await expect(page.locator('#b0Value')).toHaveValue('0', { timeout: 10_000 });
  await expect(page.locator('#bValue')).toHaveValue('');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(/without a known diffusion b-value/i);

  // 2. Manual drop of plain FSL bvals/bvecs: accepted as sidecars (no dcm2niix error), bvals does not auto-match scan_dwi.nii.
  await page.locator('#imageInput').setInputFiles([
    dwi3d,
    b03d,
    { name: 'bvals', mimeType: 'text/plain', buffer: Buffer.from('800\n') },
    { name: 'bvecs', mimeType: 'text/plain', buffer: Buffer.from('0 1 0\n') },
  ]);
  await expect(page.locator('#statusText')).toContainText(/Loaded 3 files/);
  await expect(page.locator('#bValue')).toHaveValue('');
  await expect(page.locator('#bvalSelect option')).toContainText(['None', 'bvals']);

  // Helper to capture worker postMessage payload and run the exact same planner+applier used by worker.js.
  const runCaptured = async (triggerFn) => {
    const raw = await page.evaluate(async () => {
      window.__capturedWorkerMsg = null;
      window.__capturedWorkerPromise = new Promise((res) => { window.__resolveWorkerCapture = res; });
      window.__OrigWorker = window.Worker;
      window.Worker = class MockWorker {
        async postMessage(msg) {
          const serialize = async (f) => (f ? { name: f.name, bytes: Array.from(new Uint8Array(await f.arrayBuffer())) } : null);
          const serializedFiles = {};
          for (const [k, v] of Object.entries(msg.files || {})) serializedFiles[k] = await serialize(v);
          const out = { subjectId: msg.subjectId, adcPlanArgs: msg.adcPlanArgs, files: serializedFiles };
          window.__capturedWorkerMsg = out;
          this.onmessage?.({ data: { type: 'error', message: 'mock-stop' } });
          window.__resolveWorkerCapture(out);
        }
        terminate() {}
      };
      return true;
    });
    expect(raw).toBe(true);
    try {
      await triggerFn();
      const captured = await page.evaluate(() =>
        Promise.race([
          window.__capturedWorkerPromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error('worker not invoked')), 6000)),
        ]),
      );
      const dwiVol = await loadNifti4DBytes(new Uint8Array(captured.files.dwi.bytes));
      const adcVol = captured.files.adc ? await loadNiftiBytes(new Uint8Array(captured.files.adc.bytes)) : null;
      const b0Vol = captured.files.b0 ? await loadNiftiBytes(new Uint8Array(captured.files.b0.bytes)) : null;
      const nt = dwiVol.dims[3];
      const hasAdc = Boolean(adcVol);
      const hasB0 = Boolean(b0Vol);
      const args = captured.adcPlanArgs || {};
      const dec = (entry) => (entry ? Buffer.from(entry.bytes).toString('utf8') : null);
      const dwiSidecars = nt > 1 || (!hasAdc && args.enteredBHigh == null)
        ? {
            bvalText: dec(captured.files.bval),
            bvalName: captured.files.bval?.name ?? null,
            jsonText: dec(captured.files['dwi-json']),
            jsonName: captured.files['dwi-json']?.name ?? null,
            ambiguousMessage: args.dwiAmbiguousMessage ?? null,
          }
        : null;
      const b0Sidecars = !hasAdc && hasB0 && args.enteredBLow == null
        ? {
            bvalText: dec(captured.files['b0-bval']),
            bvalName: captured.files['b0-bval']?.name ?? null,
            jsonText: dec(captured.files['b0-json']),
            jsonName: captured.files['b0-json']?.name ?? null,
            ambiguousMessage: args.b0AmbiguousMessage ?? null,
          }
        : null;
      const plan = planDwiAdcSelection({
        nt,
        hasSeparateB0: hasB0,
        hasSuppliedAdc: hasAdc,
        dwiSidecars,
        b0Sidecars,
        enteredBHigh: args.enteredBHigh ?? null,
        enteredBHighSource: args.enteredBHighSource ?? 'entered',
        enteredBLow: args.enteredBLow ?? null,
        enteredBLowSource: args.enteredBLowSource ?? 'entered',
        context: 'browser',
      });
      return { captured, applied: applyDwiAdcPlan(dwiVol, plan, { b0Input: b0Vol, adcInput: adcVol }) };
    } finally {
      await page.evaluate(() => {
        if (window.__OrigWorker) window.Worker = window.__OrigWorker;
      });
    }
  };

  const multi4d = makeMiniNii('multi_dwi.nii', [800, 450, 240]);
  const adc3d = makeMiniNii('adc.nii', 0.00076);
  const multiJsonText = '{"DiffusionBValues":[100,800,1800]}';

  // 3. Automation with supplied ADC + bValue 800 selects shell 800 (voxel 450), and bValue 1300 is refused with shell list.
  const autoAdc800 = await runCaptured(async () => {
    await page.evaluate(async ({ d, a, j }) => {
      await window.neurodeskAutomation.adopt('dwi', [new File([new Uint8Array(d)], 'multi_dwi.nii')]);
      await window.neurodeskAutomation.adopt('adc', [new File([new Uint8Array(a)], 'adc.nii')]);
      await window.neurodeskAutomation.adopt('dwi-json', [new File([j], 'custom.json', { type: 'application/json' })]);
    }, { d: Array.from(multi4d.buffer), a: Array.from(adc3d.buffer), j: multiJsonText });
    await analyzeUntilFailure(page, { bValue: 800 });
  });
  expect(autoAdc800.applied.prep.dwi.voxels[0]).toBe(450);
  expect(autoAdc800.applied.adcInfo).toEqual({ source: 'supplied', shells: [800] });

  await page.evaluate(async ({ d, a, j }) => {
    await window.neurodeskAutomation.adopt('dwi', [new File([new Uint8Array(d)], 'multi_dwi.nii')]);
    await window.neurodeskAutomation.adopt('adc', [new File([new Uint8Array(a)], 'adc.nii')]);
    await window.neurodeskAutomation.adopt('dwi-json', [new File([j], 'custom.json', { type: 'application/json' })]);
  }, { d: Array.from(multi4d.buffer), a: Array.from(adc3d.buffer), j: multiJsonText });
  await analyzeUntilFailure(page, { bValue: 1300 });
  await expect(page.locator('#statusText')).toContainText(/available shells: 100, 800, 1800/i);

  // 4. Automation with `bvals` and `custom.txt` in the `bval` role: never dropped or sent to dcm2niix.
  for (const name of ['bvals', 'custom.txt']) {
    const res = await runCaptured(async () => {
      await page.evaluate(async ({ d, a, name }) => {
        await window.neurodeskAutomation.adopt('dwi', [new File([new Uint8Array(d)], 'multi_dwi.nii')]);
        await window.neurodeskAutomation.adopt('adc', [new File([new Uint8Array(a)], 'adc.nii')]);
        await window.neurodeskAutomation.adopt('bval', [new File(['100 800 1800\n'], name, { type: 'text/plain' })]);
      }, { d: Array.from(multi4d.buffer), a: Array.from(adc3d.buffer), name });
      await analyzeUntilFailure(page);
    });
    expect(res.captured.files.bval?.name).toBe(name);
    expect(res.applied.prep.dwi.voxels[0]).toBe(240);
    expect(res.applied.adcInfo).toEqual({ source: 'supplied', shells: [1800] });
  }

  // 5. 4D DWI + supplied ADC without per-volume b-values (both no sidecar AND scalar JSON):
  //    3D + ADC keeps #bValueFields hidden; 4D + ADC with no per-volume values shows #bValue,
  //    refuses when bValue is omitted (manual & automation), and selects frames 2..N + logs frameNote in real worker when entered.
  await page.locator('#imageInput').setInputFiles([dwi3d, adc3d]);
  await expect(page.locator('#bValueFields')).toBeHidden();
  await page.locator('#imageInput').setInputFiles([
    multi4d,
    { name: 'multi_dwi.json', mimeType: 'application/json', buffer: Buffer.from(multiJsonText) },
    adc3d,
  ]);
  await expect(page.locator('#bValueFields')).toBeHidden();

  const pair4d = makeMiniNii('pair4d_dwi.nii', [800, 240]);
  const noSidecarCases = [
    {
      label: 'no-sidecar',
      dwi: pair4d,
      extraFiles: [],
      expectedDwiVoxel: 240,
      expectedNoteRe: /4D DWI \(2 volumes\) without per-volume b-values: used volume 1 as low-b \(b=0\) and volume 2 as high-b \(b=1000\)\./,
    },
    {
      label: 'scalar-json',
      dwi: multi4d,
      extraFiles: [{ name: 'multi_dwi.json', mimeType: 'application/json', buffer: Buffer.from('{"DiffusionBValue":1000}') }],
      expectedDwiVoxel: Math.sqrt(450 * 240),
      expectedNoteRe: /4D DWI \(3 volumes\) without per-volume b-values: used volume 1 as low-b \(b=0\) and volumes 2–3 as high-b \(b=1000\)\./,
    },
  ];

  // Abort external HuggingFace fetches so the REAL browser worker runs through planning + frameNote logging without downloading models.
  await page.route('https://huggingface.co/**', (route) => route.abort());
  try {
    for (const tc of noSidecarCases) {
      // (a) Manual: #bValueFields & #bValue visible, #b0Value hidden; Run without bValue refuses with actionable message.
      await page.locator('#imageInput').setInputFiles([tc.dwi, ...tc.extraFiles, adc3d]);
      await expect(page.locator('#bValueFields'), `${tc.label} manual #bValueFields`).toBeVisible();
      await expect(page.locator('#bValue'), `${tc.label} manual #bValue`).toBeVisible();
      await expect(page.locator('#b0Value'), `${tc.label} manual #b0Value`).toBeHidden();
      await page.locator('#runButton').click();
      await expect(page.locator('#statusText'), `${tc.label} manual refuse`).toContainText(/without per-volume b-values.*\.bval.*DWI b-value.*3D DWI/i);

      // (b) Manual with entered bValue=1000: hint shown, captured worker payload selects frames 2..N, AND real worker logs frameNote.
      await page.locator('#bValue').fill('1000');
      await expect(page.locator('#bValueHint')).toContainText(/volume 1 = low-b, rest = high-b \(supplied ADC\)/i);
      const manualCap = await runCaptured(async () => {
        await page.locator('#runButton').click();
      });
      expect(manualCap.applied.prep.dwi.voxels[0], `${tc.label} manual voxel`).toBeCloseTo(tc.expectedDwiVoxel, 3);
      expect(manualCap.applied.adcInfo.frameNote, `${tc.label} manual frameNote`).toMatch(tc.expectedNoteRe);

      // Real unmocked worker run (manual): confirms apps/openads/src/worker.js itself runs planDwiAdcSelection + logs frameNote.
      await page.locator('#technicalLog').evaluate((log) => log.clear());
      await page.locator('#runButton').click();
      await expect(page.locator('#technicalLog'), `${tc.label} real worker manual log`).toContainText(tc.expectedNoteRe, { timeout: 15_000 });
      await expect(page.locator('#technicalLog')).toContainText('Using supplied ADC volume');
      await expect(page.locator('#runButton')).toBeEnabled({ timeout: 15_000 });

      // (c) Automation without bValue: refused with actionable message.
      await page.evaluate(async ({ d, dName, j, jName, a }) => {
        await window.neurodeskAutomation.adopt('dwi', [new File([new Uint8Array(d)], dName)]);
        await window.neurodeskAutomation.adopt('adc', [new File([new Uint8Array(a)], 'adc.nii')]);
        if (j) await window.neurodeskAutomation.adopt('dwi-json', [new File([j], jName, { type: 'application/json' })]);
      }, {
        d: Array.from(tc.dwi.buffer),
        dName: tc.dwi.name,
        j: tc.extraFiles[0] ? tc.extraFiles[0].buffer.toString('utf8') : null,
        jName: tc.extraFiles[0]?.name ?? null,
        a: Array.from(adc3d.buffer),
      });
      await analyzeUntilFailure(page);
      await expect(page.locator('#statusText'), `${tc.label} auto refuse`).toContainText(/without per-volume b-values.*\.bval.*DWI b-value.*3D DWI/i);

      // (d) Automation with bValue=1000: selects frames 2..N + logs frameNote in real worker.
      const autoCap = await runCaptured(async () => {
        await page.evaluate(async ({ d, dName, j, jName, a }) => {
          await window.neurodeskAutomation.adopt('dwi', [new File([new Uint8Array(d)], dName)]);
          await window.neurodeskAutomation.adopt('adc', [new File([new Uint8Array(a)], 'adc.nii')]);
          if (j) await window.neurodeskAutomation.adopt('dwi-json', [new File([j], jName, { type: 'application/json' })]);
        }, {
          d: Array.from(tc.dwi.buffer),
          dName: tc.dwi.name,
          j: tc.extraFiles[0] ? tc.extraFiles[0].buffer.toString('utf8') : null,
          jName: tc.extraFiles[0]?.name ?? null,
          a: Array.from(adc3d.buffer),
        });
        await analyzeUntilFailure(page, { bValue: 1000 });
      });
      expect(autoCap.applied.prep.dwi.voxels[0], `${tc.label} auto voxel`).toBeCloseTo(tc.expectedDwiVoxel, 3);
      expect(autoCap.applied.adcInfo.frameNote, `${tc.label} auto frameNote`).toMatch(tc.expectedNoteRe);

      // Real unmocked worker run (automation).
      await page.locator('#technicalLog').evaluate((log) => log.clear());
      await page.evaluate(async ({ d, dName, j, jName, a }) => {
        await window.neurodeskAutomation.adopt('dwi', [new File([new Uint8Array(d)], dName)]);
        await window.neurodeskAutomation.adopt('adc', [new File([new Uint8Array(a)], 'adc.nii')]);
        if (j) await window.neurodeskAutomation.adopt('dwi-json', [new File([j], jName, { type: 'application/json' })]);
      }, {
        d: Array.from(tc.dwi.buffer),
        dName: tc.dwi.name,
        j: tc.extraFiles[0] ? tc.extraFiles[0].buffer.toString('utf8') : null,
        jName: tc.extraFiles[0]?.name ?? null,
        a: Array.from(adc3d.buffer),
      });
      await analyzeUntilFailure(page, { bValue: 1000 });
      await expect(page.locator('#technicalLog'), `${tc.label} real worker auto log`).toContainText(tc.expectedNoteRe, { timeout: 15_000 });
      await expect(page.locator('#runButton')).toBeEnabled({ timeout: 15_000 });
    }
  } finally {
    await page.unroute('https://huggingface.co/**');
  }

  // 6. Browser-to-worker vs CLI parity across {manual, folder drop, automation} x {without ADC, with ADC}.
  const tmp = mkdtempSync(join(tmpdir(), 'openads-browser-cli-parity-'));
  try {
    const dwiFile = join(tmp, 'multi_dwi.nii');
    const jsonFile = join(tmp, 'multi_dwi.json');
    const adcFile = join(tmp, 'adc.nii');
    writeFileSync(dwiFile, multi4d.buffer);
    writeFileSync(jsonFile, multiJsonText);
    writeFileSync(adcFile, adc3d.buffer);

    const cliComputed = await resolveCliDwiAdc({ dwi: dwiFile });
    const cliSupplied = await resolveCliDwiAdc({ dwi: dwiFile, adc: adcFile });

    for (const withAdc of [false, true]) {
      const cliRef = withAdc ? cliSupplied : cliComputed;

      // (a) Manual selection
      const man = await runCaptured(async () => {
        const list = [
          multi4d,
          { name: 'multi_dwi.json', mimeType: 'application/json', buffer: Buffer.from(multiJsonText) },
          ...(withAdc ? [adc3d] : []),
        ];
        await page.locator('#imageInput').setInputFiles(list);
        await expect(page.locator('#runButton')).toBeEnabled();
        await page.locator('#runButton').click();
      });

      // (b) Folder drop via shared drop handler
      const drop = await runCaptured(async () => {
        await page.evaluate(({ d, j, a }) => {
          const list = [
            new File([new Uint8Array(d)], 'multi_dwi.nii'),
            new File([j], 'multi_dwi.json', { type: 'application/json' }),
            ...(a ? [new File([new Uint8Array(a)], 'adc.nii')] : []),
          ];
          const child = (f) => ({ name: f.name, isFile: true, isDirectory: false, file: (done) => done(f) });
          const dir = {
            name: 'sessionA',
            isFile: false,
            isDirectory: true,
            createReader: () => {
              let first = true;
              return { readEntries: (done) => { const out = first ? list.map(child) : []; first = false; done(out); } };
            },
          };
          const ev = new Event('drop', { bubbles: true, cancelable: true });
          Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], items: [{ kind: 'file', webkitGetAsEntry: () => dir }], files: [] } });
          window.dispatchEvent(ev);
        }, { d: Array.from(multi4d.buffer), j: multiJsonText, a: withAdc ? Array.from(adc3d.buffer) : null });
        await expect(page.locator('#statusText')).toContainText(/Loaded \d+ files/);
        await page.locator('#runButton').click();
      });

      // (c) Automation
      const auto = await runCaptured(async () => {
        await page.evaluate(async ({ d, j, a }) => {
          await window.neurodeskAutomation.adopt('dwi', [new File([new Uint8Array(d)], 'multi_dwi.nii')]);
          await window.neurodeskAutomation.adopt('dwi-json', [new File([j], 'multi_dwi.json', { type: 'application/json' })]);
          if (a) await window.neurodeskAutomation.adopt('adc', [new File([new Uint8Array(a)], 'adc.nii')]);
        }, { d: Array.from(multi4d.buffer), j: multiJsonText, a: withAdc ? Array.from(adc3d.buffer) : null });
        await analyzeUntilFailure(page);
      });

      for (const [label, res] of [['manual', man], ['folder-drop', drop], ['automation', auto]]) {
        expect(Array.from(res.applied.prep.dwi.voxels), `${label} withAdc=${withAdc} dwi`).toEqual(Array.from(cliRef.prep.dwi.voxels));
        expect(Array.from(res.applied.prep.adc.voxels), `${label} withAdc=${withAdc} adc`).toEqual(Array.from(cliRef.prep.adc.voxels));
        expect(res.applied.adcInfo, `${label} withAdc=${withAdc} adcInfo`).toEqual(cliRef.adcInfo);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('empty MNI mask report shows the shared false-detection notice without [object Object]', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('./');
  const dims = [182, 218, 182];
  const nvox = dims[0] * dims[1] * dims[2];
  const buf = Buffer.alloc(352 + nvox);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(dims[0], 42);
  buf.writeInt16LE(dims[1], 44);
  buf.writeInt16LE(dims[2], 46);
  buf.writeInt16LE(2, 70);
  buf.writeInt16LE(8, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(1, 80);
  buf.writeFloatLE(1, 84);
  buf.writeFloatLE(1, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(-1, 280);
  buf.writeFloatLE(90, 292);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(-126, 308);
  buf.writeFloatLE(1, 320);
  buf.writeFloatLE(-72, 324);
  buf.write('n+1\0', 344, 'latin1');

  await page.locator('#imageInput').setInputFiles({
    name: 'sub-empty_stroke_space-MNI152.nii',
    mimeType: 'application/octet-stream',
    buffer: buf,
  });
  await page.locator('#advancedSettings summary').click();
  await page.locator('#runShap').uncheck();
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.locator('#runButton').click();
  await expect(page.locator('#reportView')).toBeVisible({ timeout: 120_000 });
  await expect(page.locator('#resultLimitationNotice')).toBeVisible();
  await expect(page.locator('#resultLimitationNotice')).toHaveText(OPENADS_LIMITATION_NOTICE);
  await expect(page.locator('#reportView')).toContainText(OPENADS_LIMITATION_NOTICE);
  await expect(page.locator('#reportView')).toContainText('0.00 mL');
  await expect(page.locator('#reportView')).not.toContainText('[object Object]');

  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#reportView').getByRole('button', { name: 'Download Report (.txt)' }).click(),
  ]);
  const txt = readFileSync(await dl.path(), 'utf8');
  expect(txt).toContain(OPENADS_LIMITATION_NOTICE);
  expect(txt).not.toContain('[object Object]');
});
