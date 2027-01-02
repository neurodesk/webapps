import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decodeNiftiBuffer, readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import { MNI2MM_AFFINE, MNI2MM_DIMS } from "../src/config.js";
import { writeFloat32Nifti } from "../src/pipeline.js";

function makeMni2mm4dBold() {
  const [nx, ny, nz] = MNI2MM_DIMS;
  const nvox = nx * ny * nz;
  const nFrames = 2;
  const data = new Float32Array(nvox * nFrames);
  // Frame 0: constant 10.0 across all voxels; Frame 1: constant 25.0 across all voxels.
  // Any weighted average of constant-signal parcels must equal the exact constant at every covered WM voxel.
  data.fill(10.0, 0, nvox);
  data.fill(25.0, nvox, nvox * 2);
  return Buffer.from(writeFloat32Nifti(data, [nx, ny, nz, nFrames], MNI2MM_AFFINE, { trSec: 2 }));
}

// Offline desktop check: feeds a 2-frame MNI152 2 mm 4D BOLD NIfTI, runs Functionnectome
// against the cached Schaefer-100 x ENIGMA Symmetric prior, and verifies exact constant preservation
// on all covered white-matter voxels plus TSV provenance.
export async function verifyOffline(page, { download }) {
  const boldBuf = makeMni2mm4dBold();
  await page.locator("#imageInput").setInputFiles({
    name: "offline_mni2mm_bold.nii",
    mimeType: "application/octet-stream",
    buffer: boldBuf,
  });
  await expect(page.locator("#fileInfo")).toContainText("offline_mni2mm_bold.nii", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Functionnectome ready", { timeout: 120000 });

  const nii = await download('#resultList .nd-volume-toggle[data-stage="functionnectome"] .nd-download-btn');
  assert.equal(nii.filename, "offline_mni2mm_functionnectome.nii");
  const raw = await decodeNiftiBuffer(nii.bytes);
  const { data, dims, frames } = readNiftiFrames(raw, Float32Array);
  assert.deepEqual(dims, [...MNI2MM_DIMS]);
  assert.equal(frames, 2);

  const nvox = dims[0] * dims[1] * dims[2];
  let covered = 0;
  for (let v = 0; v < nvox; v++) {
    const v0 = data[v];
    if (v0 !== 0) {
      covered++;
      assert.ok(Math.abs(v0 - 10.0) < 1e-4, `Frame 0 expected 10.0, got ${v0}`);
      assert.ok(Math.abs(data[nvox + v] - 25.0) < 1e-4, `Frame 1 expected 25.0, got ${data[nvox + v]}`);
    }
  }
  assert.ok(covered > 100000, `Expected >100k covered WM voxels, got ${covered}`);

  const tsv = await download('#resultList .nd-volume-toggle[data-stage="summary_tsv"] .nd-download-btn');
  const text = tsv.bytes.toString("utf8");
  assert.match(text, /region_id\tlabel\tgm_voxels/);
  assert.match(text, /Schaefer-100/);

  return { filename: nii.filename, bytes: nii.bytes.length };
}
