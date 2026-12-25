import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { evalMultiPoolLorentzian } from "@neurodesk/cest-mri";
import { analyze } from "../src/analyze.js";

function makeNifti1File(name, dims, values, { voxOffset = 352, dx = 1, dy = 1, dz = 1, xyztUnits = null } = {}) {
  const is4d = dims.length === 4;
  const nTotal = dims.reduce((a, b) => a * b, 1);
  const raw = new ArrayBuffer(voxOffset + nTotal * 4);
  const dv = new DataView(raw);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, is4d ? 4 : 3, true);
  dv.setInt16(42, dims[0], true);
  dv.setInt16(44, dims[1], true);
  dv.setInt16(46, dims[2], true);
  dv.setInt16(48, is4d ? dims[3] : 1, true);
  dv.setInt16(70, 16, true); // FLOAT32
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, dx, true);
  dv.setFloat32(84, dy, true);
  dv.setFloat32(88, dz, true);
  dv.setFloat32(92, 1, true);
  dv.setFloat32(108, voxOffset, true);
  dv.setFloat32(112, 1, true); // scl_slope
  dv.setFloat32(116, 0, true); // scl_inter
  dv.setUint8(123, xyztUnits ?? (is4d ? 10 : 2)); // mm + sec / mm
  dv.setInt16(252, 1, true); // qform_code
  dv.setInt16(254, 1, true); // sform_code
  dv.setFloat32(280, dx, true);
  dv.setFloat32(300, dy, true);
  dv.setFloat32(320, dz, true);
  const magic = "n+1\0";
  for (let i = 0; i < 4; i++) dv.setUint8(344 + i, magic.charCodeAt(i));
  const payload = new Float32Array(raw, voxOffset, nTotal);
  payload.set(values);
  const gz = gzipSync(Buffer.from(raw));
  return new File([gz], name, { type: "application/gzip" });
}

describe("apps/cest-mri analyze() integration", () => {
  it("runs asymmetry mode, handles single non-finite background voxel, and rejects vox_offset < 352", async () => {
    const sat = Array.from({ length: 33 }, (_, i) => -4 + 0.25 * i);
    const offsets = [-300, ...sat];
    const nt = offsets.length;
    const zCurve = evalMultiPoolLorentzian(sat, [1.0, 0.85, 1.3, 0.15, 0.05, 1.4, 0.02, 2.2], "3pool");

    const data = new Float32Array(4 * nt);
    // Voxels 0, 1, 2 valid; voxel 3 has a NaN saturation sample (background excluded voxelwise)
    for (let v = 0; v < 4; v++) {
      data[v] = v === 3 ? 1000 : 1000;
      for (let t = 0; t < sat.length; t++) {
        data[(t + 1) * 4 + v] = v === 3 && t === 5 ? Number.NaN : 1000 * zCurve[t];
      }
    }
    const imgFile = makeNifti1File("cest.nii.gz", [2, 2, 1, nt], data);
    const maskFile = makeNifti1File("mask.nii.gz", [2, 2, 1], new Float32Array([1, 1, 2, 2]));

    const res = await analyze(
      { image: [imgFile], mask: [maskFile] },
      {
        analysisMode: "asymmetry",
        b0Method: "smoothing_spline",
        offsetsPpm: offsets.join(", "),
        targetOffsetPpm: 3.5,
        smoothingParam: 0.95,
      }
    );

    assert.equal(res.details.diagnostics.validVoxels, 3);
    assert.equal(res.details.diagnostics.nonFiniteSampleVoxels, 1);
    assert.equal(res.tables.metrics.rows.length, 3); // Whole Mask, ROI 1, ROI 2
    assert.ok(res.images.mtr_asym_pct);
    assert.ok(res.images.mtr_rex_pct);
    assert.equal(res.tables.metrics.plots.length, 2);

    // Reject truncated/malformed single-file vox_offset < 352 on primary series
    const badFile = makeNifti1File("bad.nii.gz", [2, 2, 1, nt], data, { voxOffset: 348 });
    await assert.rejects(() => analyze({ image: [badFile] }, { offsetsPpm: offsets.join(", ") }), /vox_offset/);
  });

  it("enforces conditional external B0 map requirement and holds external B0 fixed in Lorentzian mode", async () => {
    const sat = [
      -100, -50, -30, -20, -12, -8, -6, -5, -4, -3.5, -3, -2, -1, -0.5, 0, 0.5, 1, 2, 3, 3.5, 4, 5, 6, 8, 12,
      20, 30, 50, 100,
    ];
    const offsets = [-300, ...sat];
    const nt = offsets.length;
    const zCurve = evalMultiPoolLorentzian(sat, [0.99, 0.82, 1.8, 0.14, 0.055, 1.5, 0.075, 3.2, 0.14, 48.0], "4pool");
    const data = new Float32Array(2 * nt);
    for (let v = 0; v < 2; v++) {
      data[v] = 500;
      for (let t = 0; t < sat.length; t++) data[(t + 1) * 2 + v] = 500 * zCurve[t];
    }
    const imgFile = makeNifti1File("wide.nii.gz", [2, 1, 1, nt], data);
    const b0File = makeNifti1File("b0.nii.gz", [2, 1, 1], new Float32Array([-0.22, Number.NaN]));

    // Missing b0Map in external mode must fail cleanly
    await assert.rejects(
      () =>
        analyze(
          { image: [imgFile] },
          { analysisMode: "lorentzian", b0Method: "external", offsetsPpm: offsets.join(", ") }
        ),
      /External B0 map/
    );

    // With external b0Map: voxel 0 keeps fixed -0.22 ppm; voxel 1 (NaN B0) is excluded cleanly
    const res = await analyze(
      { image: [imgFile], b0map: [b0File] },
      {
        analysisMode: "lorentzian",
        lorentzianModel: "4pool",
        b0Method: "external",
        offsetsPpm: offsets.join(", "),
      }
    );
    assert.equal(res.details.diagnostics.validVoxels, 1);
    assert.equal(res.details.diagnostics.invalidB0Voxels, 1);
    assert.ok(Math.abs(res.details.roiSummary[0].b0MedianPpm - -0.22) < 1e-5);
    assert.ok(res.images.amide_amp_pct);
    assert.ok(res.images.mt_amp_pct);
    assert.equal(res.tables.metrics.plots.length, 3);
  });

  it("accepts xyzt_units=0 assuming millimetres with warning and rejects invalid spatial unit codes", async () => {
    const sat = Array.from({ length: 17 }, (_, i) => -4 + 0.5 * i);
    const offsets = [-300, ...sat];
    const nt = offsets.length;
    const zCurve = evalMultiPoolLorentzian(sat, [1.0, 0.85, 1.3, 0.15, 0.05, 1.4, 0.02, 2.2], "3pool");
    const data = new Float32Array(2 * nt);
    for (let v = 0; v < 2; v++) {
      data[v] = 1000;
      for (let t = 0; t < sat.length; t++) data[(t + 1) * 2 + v] = 1000 * zCurve[t];
    }

    const unitlessFile = makeNifti1File("cest_unitless.nii.gz", [2, 1, 1, nt], data, { xyztUnits: 0 });
    const res = await analyze(
      { image: [unitlessFile] },
      { analysisMode: "asymmetry", b0Method: "smoothing_spline", offsetsPpm: offsets.join(", "), targetOffsetPpm: 3.5 }
    );
    assert.equal(res.details.diagnostics.validVoxels, 2);
    assert.ok(res.details.warnings.some((w) => /assumed millimetres/i.test(w)));
    assert.match(res.note, /assumed millimetres/i);

    const invalidUnitsFile = makeNifti1File("cest_badunits.nii.gz", [2, 1, 1, nt], data, { xyztUnits: 7 });
    await assert.rejects(
      () => analyze({ image: [invalidUnitsFile] }, { offsetsPpm: offsets.join(", ") }),
      /spatial units/i
    );
  });
});
