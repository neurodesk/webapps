import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { OPENADS_LIMITATION_NOTICE } from '@neurodesk/openads';
import { selectExample } from '../../../test-utils/load-example.mjs';

const examples = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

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
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 15_000 });

  await page.locator('#runButton').click();
  await expect(page.locator('#cancelButton')).toBeVisible({ timeout: 15_000 });
  await page.locator('#cancelButton').click();
  await expect(page.locator('#cancelButton')).toBeHidden({ timeout: 15_000 });
  await expect(page.locator('#statusText')).toContainText('Cancelled');
  await expect(page.locator('#runButton')).toBeEnabled();
});

test('b-value UI requires known b-value for DWI+b0, reads BIDS JSON sidecars, and hides when ADC is supplied', async ({ page }) => {
  await page.goto('./');
  const makeMiniNii = (name, val) => {
    const buf = Buffer.alloc(352 + 8 * 4);
    buf.writeInt32LE(348, 0);
    buf.writeInt16LE(3, 40);
    buf.writeInt16LE(2, 42);
    buf.writeInt16LE(2, 44);
    buf.writeInt16LE(2, 46);
    buf.writeInt16LE(16, 70);
    buf.writeInt16LE(32, 72);
    buf.writeFloatLE(1, 80);
    buf.writeFloatLE(1, 84);
    buf.writeFloatLE(1, 88);
    buf.writeFloatLE(352, 108);
    buf.writeFloatLE(1, 112);
    buf.writeUInt8(2, 123);
    buf.writeInt16LE(1, 254);
    buf.writeFloatLE(1, 280);
    buf.writeFloatLE(1, 300);
    buf.writeFloatLE(1, 320);
    buf.write('n+1\0', 344, 'latin1');
    for (let i = 0; i < 8; i++) buf.writeFloatLE(val, 352 + i * 4);
    return { name, mimeType: 'application/octet-stream', buffer: buf };
  };

  // 1. Separate DWI + b0 without sidecar: b-value field is visible, blank (not 1000), and Run refuses clearly.
  await page.locator('#imageInput').setInputFiles([
    makeMiniNii('sub-btest_dwi.nii', 200),
    makeMiniNii('sub-btest_b0.nii', 800),
  ]);
  await expect(page.locator('#bValueFields')).toBeVisible();
  await expect(page.locator('#bValue')).toHaveValue('');
  await expect(page.locator('#b0Value')).toHaveValue('0');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(/without a known diffusion b-value/i);

  // 2. Separate DWI + b0 with BIDS JSON sidecars (b_high = 800, b_low = 50): auto-populated.
  await page.locator('#imageInput').setInputFiles([
    makeMiniNii('sub-btest_dwi.nii', 200),
    { name: 'sub-btest_dwi.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ DiffusionBValue: 800 })) },
    makeMiniNii('sub-btest_b0.nii', 800),
    { name: 'sub-btest_b0.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ DiffusionBValue: 50 })) },
  ]);
  await expect(page.locator('#bValueFields')).toBeVisible();
  await expect(page.locator('#bValue')).toHaveValue('800');
  await expect(page.locator('#b0Value')).toHaveValue('50');

  // 3. Supplied ADC hides b-value fields (no b-value required).
  await page.locator('#imageInput').setInputFiles([
    makeMiniNii('sub-btest_dwi.nii', 200),
    makeMiniNii('sub-btest_adc.nii', 0.0008),
  ]);
  await expect(page.locator('#bValueFields')).toBeHidden();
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
