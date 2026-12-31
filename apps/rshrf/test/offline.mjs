import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import {
  createNiftiFromData,
  createNiftiHeaderFromVolume,
  readNifti,
} from '@neurodesk/webapp-components/file-io';

const golden = JSON.parse(readFileSync(new URL('./golden-v180.json', import.meta.url), 'utf8'));

function makeGolden4dBoldAndMask() {
  const dims3 = [4, 4, 3];
  const y5 = golden.y5;
  const nobs = y5.length;
  const tr = 2.0;
  const spatial = dims3[0] * dims3[1] * dims3[2];
  const boldData = new Float32Array(spatial * nobs);
  const maskData = new Uint8Array(spatial);

  const activeIdxs = [];
  for (let z = 1; z <= 1; z++) {
    for (let y = 1; y <= 2; y++) {
      for (let x = 1; x <= 2; x++) {
        const idx = x + dims3[0] * (y + dims3[1] * z);
        activeIdxs.push(idx);
        maskData[idx] = 1;
        for (let t = 0; t < nobs; t++) boldData[t * spatial + idx] = y5[t];
      }
    }
  }
  // Place signal outside mask at voxel 0 to verify masking is enforced.
  for (let t = 0; t < nobs; t++) boldData[t * spatial + 0] = y5[t];

  const hdr = createNiftiHeaderFromVolume({
    dims: [4, dims3[0], dims3[1], dims3[2], nobs, 1, 1, 1],
    pixDims: [1, 3, 3, 3, tr, 1, 1, 1],
  });
  const boldBuf = Buffer.from(createNiftiFromData(boldData, hdr, { dims: [...dims3, nobs], clampCalMax: false }));
  const maskBuf = Buffer.from(createNiftiFromData(maskData, hdr, { dims: dims3, clampCalMax: false }));
  return { boldBuf, maskBuf, activeIdxs };
}

// Offline desktop check: feeds a compact 4D BOLD NIfTI built from the independent rsHRF v1.8.0
// container golden signal (`golden-v180.json`) and verifies downloaded Height and T2P maps
// match the container's exact values (`para` = [2.750041, 7.333333, 8.0]).
export async function verifyOffline(page, { download }) {
  const { boldBuf, maskBuf, activeIdxs } = makeGolden4dBoldAndMask();
  await page.locator('#imageInput').setInputFiles({
    name: 'offline_rest_bold.nii',
    mimeType: 'application/octet-stream',
    buffer: boldBuf,
  });
  await expect(page.locator('#fileInfo')).toContainText('offline_rest_bold.nii', { timeout: 60000 });
  await page.locator('#maskInput').setInputFiles({
    name: 'offline_mask.nii',
    mimeType: 'application/octet-stream',
    buffer: maskBuf,
  });
  await expect(page.locator('#maskInfo')).toContainText('offline_mask.nii', { timeout: 30000 });
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText(`HRF estimated across ${activeIdxs.length} voxels`, { timeout: 120000 });

  const refPara = golden.cases.synth_canon2dd.para;
  const heightOut = await download('#resultList .nd-volume-toggle[data-stage="height"] .nd-download-btn');
  assert.equal(heightOut.filename, 'offline_rest_height.nii');
  const heightVol = await readNifti(heightOut.bytes, Float32Array);
  assert.equal(heightVol.data[0], 0, 'Unmasked voxel must stay zero');
  for (const idx of activeIdxs) {
    assert.ok(Math.abs(heightVol.data[idx] - refPara[0]) < 1e-4, `Height ${heightVol.data[idx]} vs container ${refPara[0]}`);
  }

  const t2pOut = await download('#resultList .nd-volume-toggle[data-stage="t2p"] .nd-download-btn');
  assert.equal(t2pOut.filename, 'offline_rest_T2P.nii');
  const t2pVol = await readNifti(t2pOut.bytes, Float32Array);
  for (const idx of activeIdxs) {
    assert.ok(Math.abs(t2pVol.data[idx] - refPara[1]) < 1e-4, `T2P ${t2pVol.data[idx]} vs container ${refPara[1]}`);
  }

  return { filename: t2pOut.filename, bytes: t2pOut.bytes.length };
}
