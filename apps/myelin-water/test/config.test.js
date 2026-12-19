import assert from "node:assert/strict";
import test from "node:test";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { epgDecayCurve } from "@neurodesk/myelin-water";
import { analyze } from "../src/analyze.js";

function make4DFile(name, dims3, frames, data, affine) {
  const [nx, ny, nz] = dims3;
  const nVox = nx * ny * nz;
  const nSamples = nVox * frames;
  const buf = new ArrayBuffer(352 + nSamples * 4);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 4, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, frames, true);
  dv.setInt16(70, 16, true); // float32
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 2, true);
  dv.setFloat32(84, 2, true);
  dv.setFloat32(88, 2, true);
  dv.setFloat32(92, 0.01, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  dv.setUint8(123, 2); // mm
  dv.setInt16(252, 0, true);
  dv.setInt16(254, 1, true); // sform_code = 1
  const a = affine ?? [
    [2, 0, 0, 0],
    [0, 2, 0, 0],
    [0, 0, 2, 0],
    [0, 0, 0, 1],
  ];
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      dv.setFloat32(280 + (r * 4 + c) * 4, a[r][c], true);
    }
  }
  const magic = "n+1\0";
  for (let i = 0; i < 4; i += 1) dv.setUint8(344 + i, magic.charCodeAt(i));
  new Float32Array(buf, 352, nSamples).set(data);
  return new File([buf], name, { type: "application/octet-stream" });
}

function make3DFile(name, dims3, data, affine) {
  const bytes = writeNiftiVolume(
    {
      dims: dims3,
      affine: affine ?? [
        [2, 0, 0, 0],
        [0, 2, 0, 0],
        [0, 0, 2, 0],
        [0, 0, 0, 1],
      ],
      data,
    },
    name,
  );
  return new File([bytes], name, { type: "application/octet-stream" });
}

test("analyze runs EPG opt-alpha + chi2 on synthetic 4D NIfTI with multi-ROI mask and emits all artifacts", async () => {
  const dims = [3, 3, 2];
  const nVox = 18;
  const nTE = 32;
  const cMw = epgDecayCurve(nTE, 155, 10, 18, 1000, 180);
  const cIe = epgDecayCurve(nTE, 155, 10, 80, 1000, 180);

  const data4d = new Float32Array(nVox * nTE);
  const mask = new Float32Array(nVox);
  for (let v = 0; v < nVox; v += 1) {
    const mwf = v < 9 ? 0.15 : 0.05;
    mask[v] = v < 9 ? 1 : 2;
    for (let t = 0; t < nTE; t += 1) {
      const noise = 0.002 * Math.sin(2.1 * t + 0.3 * v);
      data4d[t * nVox + v] = 1000 * (mwf * cMw[t] + (1 - mwf) * cIe[t] + noise);
    }
  }

  const out = await analyze(
    {
      image: [make4DFile("mese.nii", dims, nTE, data4d)],
      mask: [make3DFile("mask.nii", dims, mask)],
    },
    {
      model: "epg",
      flipAngleMode: "optimize",
      echoSpacingMs: 10,
      regularization: "chi2",
      chi2Factor: 1.02,
      t1Ms: 1000,
    },
  );

  assert.equal(out.details.counts.validVoxels, nVox);
  // Overall + roi_1 + roi_2 rows
  assert.equal(out.tables.metrics.rows.length, 3);
  assert.equal(out.tables.spectrum.rows.length, 40);
  assert.ok(out.images.mwf_pct && out.images.alpha_deg && out.images.fnr && out.images.valid_mask);
  const roi1Mwf = out.tables.metrics.rows[1][4];
  const roi2Mwf = out.tables.metrics.rows[2][4];
  assert.ok(roi1Mwf > roi2Mwf + 5, `Expected ROI 1 MWF (${roi1Mwf}) > ROI 2 MWF (${roi2Mwf}) + 5`);
  assert.ok(Math.abs(out.details.summary.alpha_deg.median - 155) < 3.0);
});

test("analyze omits alpha_deg in exponential mode and rejects misaligned mask or missing B1 map", async () => {
  const dims = [2, 2, 2];
  const nVox = 8;
  const nTE = 16;
  const data4d = new Float32Array(nVox * nTE);
  for (let v = 0; v < nVox; v += 1) {
    for (let t = 0; t < nTE; t += 1) {
      data4d[t * nVox + v] = 500 * Math.exp(-((t + 1) * 10) / 75);
    }
  }
  const imgFile = make4DFile("exp.nii", dims, nTE, data4d);

  const expOut = await analyze(
    { image: [imgFile] },
    { model: "exponential", echoSpacingMs: 10, regularization: "none" },
  );
  assert.equal(expOut.images.alpha_deg, undefined);
  assert.equal(expOut.details.counts.validVoxels, nVox);
  assert.equal("flipAngleMode" in expOut.details.parameters, false);
  assert.equal("t1Ms" in expOut.details.parameters, false);

  // Blank/NaN maskThresholdPct is ignored when an explicit ROI mask is supplied
  const validMask = make3DFile("mask.nii", dims, new Float32Array(nVox).fill(1));
  const maskedOut = await analyze(
    { image: [imgFile], mask: [validMask] },
    { model: "exponential", echoSpacingMs: 10, regularization: "none", maskThresholdPct: Number.NaN },
  );
  assert.equal(maskedOut.details.counts.validVoxels, nVox);
  assert.equal("maskThresholdPct" in maskedOut.details.parameters, false);

  await assert.rejects(
    () => analyze({ image: [imgFile] }, { model: "epg", flipAngleMode: "b1map", echoSpacingMs: 10 }),
    /requires a 3D transmit B1\+ map/,
  );

  // Reject malformed companion NIfTI headers (negative trailing dim or fractional vox_offset)
  const rawMaskBytes = new Uint8Array(await validMask.arrayBuffer());
  const badDim4Bytes = rawMaskBytes.slice();
  const dvBadDim = new DataView(badDim4Bytes.buffer);
  dvBadDim.setInt16(40, 4, true); // dim[0] = 4
  dvBadDim.setInt16(48, -2, true); // dim[4] = -2
  await assert.rejects(
    () =>
      analyze(
        { image: [imgFile], mask: [new File([badDim4Bytes], "bad_dim4.nii")] },
        { model: "exponential", echoSpacingMs: 10 },
      ),
    /trailing dimensions must equal 1/,
  );

  const badOffsetBytes = rawMaskBytes.slice();
  new DataView(badOffsetBytes.buffer).setFloat32(108, 351.5, true);
  await assert.rejects(
    () =>
      analyze(
        { image: [imgFile], mask: [new File([badOffsetBytes], "bad_off.nii")] },
        { model: "exponential", echoSpacingMs: 10 },
      ),
    /invalid vox_offset/,
  );

  const shiftedMask = make3DFile("shifted.nii", dims, new Float32Array(nVox).fill(1), [
    [2, 0, 0, 10],
    [0, 2, 0, 0],
    [0, 0, 2, 0],
    [0, 0, 0, 1],
  ]);
  await assert.rejects(
    () => analyze({ image: [imgFile], mask: [shiftedMask] }, { model: "exponential", echoSpacingMs: 10 }),
    /Image grids differ/,
  );
});
