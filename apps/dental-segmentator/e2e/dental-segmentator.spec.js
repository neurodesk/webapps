import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { decodeNiftiVolume, encodeNiftiGz } from '@neurodesk/dental-core';
import { cbctExample, cbctFile, pinned, routeExample, routeModel } from './fixtures.mjs';

/**
 * Extract a tight central 1-patch clinical jaw ROI (96x96x80 @ 0.50 mm = 48x48x40 mm) from the
 * pinned CC-BY-4.0 STS-3D-Tooth clinical CBCT so real ONNX Runtime Web 3D nnU-Net inference runs
 * cleanly in a single 128x160x112 patch on CPU CI runners while testing real clinical anatomy.
 */
async function buildSinglePatchClinicalRoi() {
  const bytes = await pinned(cbctFile);
  const vol = await decodeNiftiVolume(new Uint8Array(bytes));
  const [nx, ny, nz] = vol.dims;
  const cx = 96;
  const cy = 96;
  const cz = 80;
  const x0 = Math.floor((nx - cx) / 2);
  const y0 = Math.floor((ny - cy) / 2);
  const z0 = Math.floor((nz - cz) / 2);
  const crop = new Int16Array(cx * cy * cz);
  const xy = nx * ny;
  let dst = 0;
  for (let k = 0; k < cz; k++) {
    for (let j = 0; j < cy; j++) {
      const srcRow = (z0 + k) * xy + (y0 + j) * nx + x0;
      for (let i = 0; i < cx; i++) {
        crop[dst++] = vol.data[srcRow + i];
      }
    }
  }
  const affine = [...vol.affine];
  affine[3] += vol.affine[0] * x0 + vol.affine[1] * y0 + vol.affine[2] * z0;
  affine[7] += vol.affine[4] * x0 + vol.affine[5] * y0 + vol.affine[6] * z0;
  affine[11] += vol.affine[8] * x0 + vol.affine[9] * y0 + vol.affine[10] * z0;
  return Buffer.from(await encodeNiftiGz({ dims: [cx, cy, cz], affine, data: crop, datatype: 'INT16' }));
}

test('runs real DentalSegmentator 3D nnU-Net ONNX WASM inference on clinical CBCT jaw ROI and downloads 5-class NIfTI mask + JSON', async ({ page }) => {
  test.setTimeout(300000);
  await routeModel(page);
  const roiGz = await buildSinglePatchClinicalRoi();

  await page.goto('./');
  await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
  await expect(page.locator('#runBtn')).toBeDisabled();
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);

  await page.locator('#cbctInput').setInputFiles({
    name: 'sts3d-clinical-roi.nii.gz',
    mimeType: 'application/gzip',
    buffer: roiGz,
  });
  await expect(page.locator('#runBtn')).toBeEnabled({ timeout: 30000 });
  await page.locator('#settingsSection').evaluate((el) => { el.open = true; });
  await page.locator('#stepSize').selectOption('1');
  await page.locator('#exportStlClass').selectOption('teeth');
  await page.locator('#backend').selectOption('wasm');
  await page.locator('#runBtn').click();

  await expect(page.locator('#statusText')).toContainText('Segmentation complete', { timeout: 240000 });
  await expect(page.locator('#outputSection')).toHaveAttribute('open', '');

  await page.locator('nd-viewer-toolbar').getByRole('button', { name: 'Volumes', exact: true }).click();
  await expect(page.locator('#reportView')).toContainText('Upper Teeth');
  await expect(page.locator('#reportView')).toContainText('Lower Teeth');

  const dlMask = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle:has-text("Segmentation Mask") .nd-download-btn').click();
  const maskFile = await dlMask;
  const rawNii = gunzipSync(readFileSync(await maskFile.path()));
  expect(rawNii.readInt16LE(70)).toBe(2); // UINT8
  const labels = new Set(rawNii.subarray(352));
  expect(labels.size).toBeGreaterThanOrEqual(4);

  const dlReport = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle:has-text("Volumetric Report") .nd-download-btn').click();
  const repFile = await dlReport;
  const report = JSON.parse(readFileSync(await repFile.path(), 'utf8'));
  expect(report.app.id).toBe('dental-segmentator');
  expect(report.detectedClasses).toBeGreaterThanOrEqual(3);

  // Verify binary STL surface download is a real valid binary STL (84 + 50 * triangleCount bytes)
  const dlStl = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle:has-text("3D Surface Mesh") .nd-download-btn').click();
  const stlFile = await dlStl;
  const stlBuf = readFileSync(await stlFile.path());
  expect(stlBuf.byteLength).toBeGreaterThan(84);
  const triCount = stlBuf.readUInt32LE(80);
  expect(triCount).toBeGreaterThan(0);
  expect(stlBuf.byteLength).toBe(84 + 50 * triCount);
});

test('example loading loads pinned STS-3D CBCT cleanly', async ({ page }) => {
  await routeExample(page, cbctFile);
  await page.goto('./');
  await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption(cbctExample.id);
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 30000 });
  await expect(page.locator('#runBtn')).toBeEnabled();
});

test('example loading can be cancelled cleanly from footer cancel button', async ({ page }) => {
  await page.route(cbctFile.url, async () => {
    await new Promise(() => {});
  });
  await page.goto('./');
  await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption(cbctExample.id);
  await expect(page.locator('#cancelButton')).toBeVisible();
  await page.locator('#cancelButton').click();
  await expect(page.locator('#statusText')).toContainText(/cancelled/i);
});
