import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { expect } from "@playwright/test";
import {
  createNiftiHeaderFromVolume,
  createNiftiFromData,
  parseNiftiHeader,
  readNiftiFrames,
} from "../../../packages/components/src/file-io/NiftiUtils.js";

/** Build a compact synthetic 4D BOLD NIfTI with a known X-axis hemodynamic lag gradient. */
export function makeSyntheticBoldNifti({ nx = 12, ny = 12, nz = 10, nt = 36, trSec = 2.0 } = {}) {
  const nVox = nx * ny * nz;
  const data = new Float32Array(nVox * nt);
  const sLfoAt = (t) =>
    Math.sin(2 * Math.PI * 0.04 * t) +
    0.6 * Math.sin(2 * Math.PI * 0.085 * t + 0.8);

  for (let z = 1; z < nz - 1; z += 1) {
    for (let y = 1; y < ny - 1; y += 1) {
      for (let x = 1; x < nx - 1; x += 1) {
        const v = z * nx * ny + y * nx + x;
        const lag = -2.0 + (4.0 * (x - 1)) / (nx - 3);
        for (let t = 0; t < nt; t += 1) {
          data[t * nVox + v] = 1000 + 30 * sLfoAt(t * trSec - lag);
        }
      }
    }
  }

  const header = createNiftiHeaderFromVolume({
    dims: [nx, ny, nz, nt],
    pixDims: [1, 3, 3, 3, trSec],
  });
  return Buffer.from(createNiftiFromData(data, header, { dims: [nx, ny, nz, nt] }));
}

// Offline desktop check: feeds a synthetic lagged 4D BOLD volume, runs Rapidtide locally,
// and verifies the downloaded maxtime NIfTI map recovers the lag gradient cleanly.
export async function verifyOffline(page, { download }) {
  const boldBytes = makeSyntheticBoldNifti();
  await page.locator("#imageInput").setInputFiles({
    name: "synthetic_bold.nii",
    mimeType: "application/octet-stream",
    buffer: boldBytes,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic_bold.nii", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#passes").fill("2");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Rapidtide complete", { timeout: 60000 });

  const result = await download('#resultList .nd-volume-toggle[data-stage="maxtime"] .nd-download-btn');
  assert.equal(result.filename, "synthetic_bold_desc-maxtime_map.nii.gz");
  const raw = gunzipSync(result.bytes);
  const hdr = parseNiftiHeader(raw);
  assert.deepEqual(hdr.dims.slice(1, 4), [12, 12, 10]);
  const { data: lags } = readNiftiFrames(raw, Float32Array);

  // Posterior vs anterior slices along X should show monotonic lag increase
  const xy = 12 * 12;
  const earlyLag = lags[5 * xy + 5 * 12 + 2];
  const lateLag = lags[5 * xy + 5 * 12 + 9];
  assert.ok(lateLag > earlyLag + 1.5, `Expected lateLag (${lateLag}) > earlyLag (${earlyLag}) + 1.5s`);
  return { filename: result.filename, bytes: result.bytes.length };
}
