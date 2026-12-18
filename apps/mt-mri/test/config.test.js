import assert from "node:assert/strict";
import test from "node:test";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { analyze } from "../src/analyze.js";

function makeVolumeFile(name, dims, data, affine) {
  const bytes = writeNiftiVolume(
    {
      dims,
      affine: affine ?? [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
      data,
    },
    name
  );
  return new File([bytes], name, { type: "application/octet-stream" });
}

test("analyze computes MTsat, T1, R1, MTR, and ROI summaries end-to-end on NIfTI volumes", async () => {
  const dims = [4, 4, 3];
  const n = 48;
  // Synthetic 3T FLASH signals with known ground truth (T1 = 1.0 s, A = 1000, MTsat ≈ 2.5 p.u.)
  const pdw = new Float32Array(n).fill(500);
  const t1w = new Float32Array(n).fill(280);
  const mtw = new Float32Array(n).fill(310);
  const mask = new Float32Array(n);
  for (let i = 0; i < 24; i++) mask[i] = 1;
  for (let i = 24; i < 48; i++) mask[i] = 2;

  const out = await analyze(
    {
      mtw: [makeVolumeFile("mtw.nii", dims, mtw)],
      pdw: [makeVolumeFile("pdw.nii", dims, pdw)],
      t1w: [makeVolumeFile("t1w.nii", dims, t1w)],
      mask: [makeVolumeFile("mask.nii", dims, mask)],
    },
    {
      mode: "mtsat",
      mtFlipDeg: 6,
      mtTrMs: 28,
      pdFlipDeg: 6,
      pdTrMs: 28,
      t1FlipDeg: 20,
      t1TrMs: 18,
      angleApprox: "tangent",
      b1Units: "relative",
      b1CorrectionModel: "helms",
      b1Factor: 0.4,
    }
  );

  assert.equal(out.details.mode, "mtsat");
  assert.equal(out.details.b1Corrected, false);
  assert.equal(out.details.exportMtr, true);
  assert.equal(out.details.regions.length, 2);
  assert.equal(out.details.overall.mtsat.count, n);
  assert.ok(out.details.overall.mtsat.median > 0);
  assert.ok(out.details.overall.t1.median > 0);
  assert.ok(Math.abs(out.details.overall.mtr.median - 38) < 1e-4);
  assert.ok(out.images.mtsat && out.images.t1_s && out.images.r1_s1 && out.images.mtr && out.images.valid_mask);
  assert.ok(!("b1Units" in out.details.parameters));
});

test("analyze supports 2-volume MTR mode and rejects misaligned grids", async () => {
  const dims = [4, 4, 2];
  const n = 32;
  const pdw = new Float32Array(n).fill(400);
  const mtw = new Float32Array(n).fill(260);

  const mtrOut = await analyze(
    {
      mtw: [makeVolumeFile("mtw.nii", dims, mtw)],
      pdw: [makeVolumeFile("pdw.nii", dims, pdw)],
    },
    { mode: "mtr" }
  );
  assert.equal(mtrOut.details.mode, "mtr");
  assert.ok(Math.abs(mtrOut.details.overall.mtr.median - 35) < 1e-4);
  assert.equal(mtrOut.images.mtsat, undefined);
  assert.ok(mtrOut.images.mtr && mtrOut.images.valid_mask);

  const shiftedPdw = makeVolumeFile("pdw_shifted.nii", dims, pdw, [
    [1, 0, 0, 5],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ]);
  await assert.rejects(
    () => analyze({ mtw: [makeVolumeFile("mtw.nii", dims, mtw)], pdw: [shiftedPdw] }, { mode: "mtr" }),
    /Image grids differ/
  );
});
