import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import {
  createNiftiFromData,
  createNiftiHeaderFromVolume,
  readNifti,
} from '@neurodesk/webapp-components/file-io';

const golden = JSON.parse(readFileSync(new URL('./golden-v120.json', import.meta.url), 'utf8'));

function makeGoldenInputs() {
  const dims3 = golden.dims;
  const [nt1, nt2] = golden.nTimes;
  const hdr1 = createNiftiHeaderFromVolume({
    dims: [4, ...dims3, nt1, 1, 1, 1],
    pixDims: [1, 3, 3, 4, golden.tr, 1, 1, 1],
  });
  const hdr2 = createNiftiHeaderFromVolume({
    dims: [4, ...dims3, nt2, 1, 1, 1],
    pixDims: [1, 3, 3, 4, golden.tr, 1, 1, 1],
  });
  return {
    bold1: Buffer.from(createNiftiFromData(Float32Array.from(golden.run1_int16), hdr1, { dims: [...dims3, nt1], clampCalMax: false })),
    bold2: Buffer.from(createNiftiFromData(Float32Array.from(golden.run2_int16), hdr2, { dims: [...dims3, nt2], clampCalMax: false })),
    events1: Buffer.from(golden.events1_tsv, 'utf8'),
    events2: Buffer.from(golden.events2_tsv, 'utf8'),
  };
}

// Offline desktop check: feeds the compact 2-run real ds000102 sub-block (`golden-v120.json`)
// and verifies downloaded R2, HRFindex, and FRACvalue maps match the glmsingle_1.2.0_20261112 container.
export async function verifyOffline(page, { download }) {
  const { bold1, bold2, events1, events2 } = makeGoldenInputs();
  await page.locator('#imageInput').setInputFiles([
    { name: 'offline_run-1_bold.nii', mimeType: 'application/octet-stream', buffer: bold1 },
    { name: 'offline_run-2_bold.nii', mimeType: 'application/octet-stream', buffer: bold2 },
  ]);
  await expect(page.locator('#fileInfo')).toContainText('2 BOLD runs', { timeout: 60000 });

  await page.locator('#eventsInput').setInputFiles([
    { name: 'offline_run-1_events.tsv', mimeType: 'text/tab-separated-values', buffer: events1 },
    { name: 'offline_run-2_events.tsv', mimeType: 'text/tab-separated-values', buffer: events2 },
  ]);
  await expect(page.locator('#eventsInfo')).toContainText('2 event/design runs', { timeout: 30000 });

  await page.getByText('Advanced settings', { exact: true }).click();
  await page.locator('#nPcsInput').fill(String(golden.n_pcs));
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(`GLMsingle (TYPED) complete: 48 trials, ${golden.ref.pcnum} PCs`, {
    timeout: 120000,
  });

  const r2Out = await download('#resultList .nd-volume-toggle[data-stage="r2"] .nd-download-btn');
  assert.equal(r2Out.filename, 'offline_R2.nii');
  const r2Vol = await readNifti(r2Out.bytes, Float32Array);
  for (let i = 0; i < golden.ref.typed_R2.length; i++) {
    assert.ok(
      Math.abs(r2Vol.data[i] - golden.ref.typed_R2[i]) < 1e-2,
      `Type D R2 mismatch at voxel ${i}: ${r2Vol.data[i]} vs ${golden.ref.typed_R2[i]}`,
    );
  }

  const hrfOut = await download('#resultList .nd-volume-toggle[data-stage="hrfIndex"] .nd-download-btn');
  assert.equal(hrfOut.filename, 'offline_HRFindex.nii');
  const hrfVol = await readNifti(hrfOut.bytes, Float32Array);
  for (let i = 0; i < golden.ref.typeb_HRFindex.length; i++) {
    assert.equal(Math.round(hrfVol.data[i]), golden.ref.typeb_HRFindex[i] + 1);
  }

  const fracOut = await download('#resultList .nd-volume-toggle[data-stage="fracValue"] .nd-download-btn');
  assert.equal(fracOut.filename, 'offline_FRACvalue.nii');
  const fracVol = await readNifti(fracOut.bytes, Float32Array);
  for (let i = 0; i < golden.ref.typed_FRACvalue.length; i++) {
    assert.ok(Math.abs(fracVol.data[i] - golden.ref.typed_FRACvalue[i]) < 1e-3);
  }

  return { filename: r2Out.filename, bytes: r2Out.bytes.length };
}
