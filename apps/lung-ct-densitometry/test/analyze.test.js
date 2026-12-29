import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { analyze } from "../src/analyze.js";

function makeNiftiGz(
  dims,
  values,
  { datatype = 4, xyztUnits = 2, voxOffset = 352, spacing = [1, 1, 1], sclSlope = 1, sclInter = 0 } = {}
) {
  const nTotal = dims[0] * dims[1] * dims[2];
  const bytesPer = datatype === 4 ? 2 : datatype === 16 ? 4 : 8;
  const raw = new ArrayBuffer(Math.max(352, voxOffset) + nTotal * bytesPer);
  const dv = new DataView(raw);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, dims[0], true);
  dv.setInt16(44, dims[1], true);
  dv.setInt16(46, dims[2], true);
  dv.setInt16(70, datatype, true);
  dv.setInt16(72, bytesPer * 8, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, spacing[0], true);
  dv.setFloat32(84, spacing[1], true);
  dv.setFloat32(88, spacing[2], true);
  dv.setFloat32(108, voxOffset, true);
  dv.setFloat32(112, sclSlope, true);
  dv.setFloat32(116, sclInter, true);
  dv.setUint8(123, xyztUnits);
  dv.setInt16(252, 1, true);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, spacing[0], true);
  dv.setFloat32(300, spacing[1], true);
  dv.setFloat32(320, spacing[2], true);
  const magic = "n+1\0";
  for (let i = 0; i < 4; i++) dv.setUint8(344 + i, magic.charCodeAt(i));
  const payloadOffset = Math.max(352, voxOffset);
  if (datatype === 4) new Int16Array(raw, payloadOffset, nTotal).set(values);
  else if (datatype === 16) new Float32Array(raw, payloadOffset, nTotal).set(values);
  else new Float64Array(raw, payloadOffset, nTotal).set(values);
  return gzipSync(Buffer.from(raw));
}

function asFile(name, buf) {
  return { name, async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); } };
}

describe("apps/lung-ct-densitometry analyze() integration", () => {
  it("computes bilateral masked densitometry, assumes mm with warning for xyzt_units=0, and rejects reserved units and invalid vox_offset", async () => {
    const dims = [10, 10, 10];
    const n = 1000;
    const ct = new Int16Array(n).fill(-1000);
    const mask = new Int16Array(n).fill(0);
    // Label 1: 40 voxels at -850 HU, Label 2: 40 voxels at -350 HU
    for (let z = 3; z < 7; z++) {
      for (let y = 3; y < 8; y++) {
        for (let x = 2; x < 4; x++) {
          const i = x + 10 * (y + 10 * z);
          ct[i] = -850;
          mask[i] = 1;
        }
        for (let x = 6; x < 8; x++) {
          const i = x + 10 * (y + 10 * z);
          ct[i] = -350;
          mask[i] = 2;
        }
      }
    }

    const res = await analyze(
      {
        image: [asFile("ct.nii.gz", makeNiftiGz(dims, ct))],
        mask: [asFile("mask.nii.gz", makeNiftiGz(dims, mask))],
      },
      { aerationPreset: "clinical_gattinoni" }
    );

    assert.equal(res.details.roiSummary.length, 3);
    assert.equal(res.details.roiSummary[0].region, "Whole Lung");
    assert.equal(res.details.roiSummary[0].voxelCount, 80);
    assert.ok(Math.abs(res.details.roiSummary[0].meanHu - -600) < 1e-6);
    assert.ok(Math.abs(res.details.roiSummary[1].meanHu - -850) < 1e-6);
    assert.ok(Math.abs(res.details.roiSummary[2].meanHu - -350) < 1e-6);
    assert.equal(res.tables.metrics.plots.length, 2);
    assert.ok(res.images.aeration_map && res.images.air_fraction_map && res.images.lung_mask);

    // Must accept xyzt_units=0 assuming millimetres with an explicit warning in note and provenance
    const resUnitless = await analyze(
      {
        image: [asFile("nounits.nii.gz", makeNiftiGz(dims, ct, { xyztUnits: 0 }))],
        mask: [asFile("mask.nii.gz", makeNiftiGz(dims, mask, { xyztUnits: 2 }))],
      },
      { aerationPreset: "clinical_gattinoni" }
    );
    assert.equal(resUnitless.details.roiSummary[0].voxelCount, 80);
    assert.equal(resUnitless.details.roiSummary[0].volumeMl, res.details.roiSummary[0].volumeMl);
    assert.equal(resUnitless.details.diagnostics.assumedMillimetres, true);
    assert.ok(resUnitless.details.warnings.some((w) => /assumed millimetres/i.test(w)));
    assert.match(resUnitless.note, /assumed millimetres/i);

    // Must still reject reserved spatial unit codes (4..7)
    await assert.rejects(
      () =>
        analyze(
          { image: [asFile("badunits.nii.gz", makeNiftiGz(dims, ct, { xyztUnits: 4 }))] },
          { aerationPreset: "clinical_gattinoni" }
        ),
      /spatial units/
    );

    // Must reject single-file vox_offset < 352
    await assert.rejects(
      () =>
        analyze(
          { image: [asFile("badoff.nii.gz", makeNiftiGz(dims, ct, { voxOffset: 348 }))] },
          { aerationPreset: "clinical_gattinoni" }
        ),
      /vox_offset/
    );
  });

  it("handles float32 CT with a non-finite background voxel and runs preliminary auto-segmentation", async () => {
    const dims = [16, 16, 12];
    const n = 16 * 16 * 12;
    const ct = new Float32Array(n).fill(-1000);
    const idx = (x, y, z) => x + 16 * (y + 16 * z);
    for (let z = 0; z < 12; z++) {
      for (let y = 2; y < 14; y++) {
        for (let x = 2; x < 14; x++) ct[idx(x, y, z)] = 50;
      }
    }
    for (let z = 3; z < 9; z++) {
      for (let y = 5; y < 11; y++) {
        for (let x = 5; x < 11; x++) ct[idx(x, y, z)] = -750;
      }
    }
    ct[0] = Number.NaN; // exterior non-finite voxel must not crash decode

    const res = await analyze(
      { image: [asFile("float_ct.nii.gz", makeNiftiGz(dims, ct, { datatype: 16 }))] },
      { aerationPreset: "preclinical_murine", autoUpperHu: -200, autoLowerHu: -1050, fillHoles2d: "yes" }
    );
    assert.equal(res.details.diagnostics.autoSegmented, true);
    assert.equal(res.details.diagnostics.preliminaryThresholdMask, true);
    assert.equal(res.details.roiSummary[0].voxelCount, 216);
    assert.ok(Math.abs(res.details.roiSummary[0].meanHu - -750) < 1e-4);
  });

  it("produces identical physical volume across mm, micron, and meter NIfTI headers and preserves scaled HU threshold precision", async () => {
    const dims = [4, 4, 4];
    const ct = new Int16Array(64).fill(-800);
    const mask = new Int16Array(64).fill(1);

    const resMm = await analyze(
      {
        image: [asFile("mm.nii.gz", makeNiftiGz(dims, ct, { xyztUnits: 2, spacing: [0.14, 0.14, 0.14] }))],
        mask: [asFile("m_mm.nii.gz", makeNiftiGz(dims, mask, { xyztUnits: 2, spacing: [0.14, 0.14, 0.14] }))],
      },
      { aerationPreset: "clinical_gattinoni" }
    );
    const resUm = await analyze(
      {
        image: [asFile("um.nii.gz", makeNiftiGz(dims, ct, { xyztUnits: 3, spacing: [140, 140, 140] }))],
        mask: [asFile("m_mm.nii.gz", makeNiftiGz(dims, mask, { xyztUnits: 2, spacing: [0.14, 0.14, 0.14] }))],
      },
      { aerationPreset: "clinical_gattinoni" }
    );
    const resM = await analyze(
      {
        image: [asFile("m.nii.gz", makeNiftiGz(dims, ct, { xyztUnits: 1, spacing: [0.00014, 0.00014, 0.00014] }))],
        mask: [asFile("m_m.nii.gz", makeNiftiGz(dims, mask, { xyztUnits: 1, spacing: [0.00014, 0.00014, 0.00014] }))],
      },
      { aerationPreset: "clinical_gattinoni" }
    );

    const expectedVolMl = (64 * 0.14 * 0.14 * 0.14) / 1000;
    for (const r of [resMm, resUm, resM]) {
      assert.ok(Math.abs(r.details.roiSummary[0].volumeMl - expectedVolMl) < 1e-9);
      assert.ok(Math.abs(r.details.roiSummary[0].massG - resMm.details.roiSummary[0].massG) < 1e-9);
    }

    // Scaled int16 producing -950.00001 HU must stay strictly < -950 HU (LAA-950 == 100%)
    const scaledRaw = new Int16Array(64).fill(-1);
    const resScaled = await analyze(
      {
        image: [asFile("scaled.nii.gz", makeNiftiGz(dims, scaledRaw, { sclSlope: 1e-5, sclInter: -950 }))],
        mask: [asFile("mask.nii.gz", makeNiftiGz(dims, mask))],
      },
      { aerationPreset: "clinical_gattinoni" }
    );
    assert.equal(resScaled.details.roiSummary[0].laa950Pct, 100);
  });
});
