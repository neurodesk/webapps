import test from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";

function makeNifti1(dims, frames, data, { voxOffset = 352, xyztUnits = 10, spacing = [2, 2, 4] } = {}) {
  const volSize = dims[0] * dims[1] * dims[2];
  const total = volSize * frames;
  const buf = new ArrayBuffer(voxOffset + total * 4);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, frames > 1 ? 4 : 3, true);
  dv.setInt16(42, dims[0], true);
  dv.setInt16(44, dims[1], true);
  dv.setInt16(46, dims[2], true);
  dv.setInt16(48, frames, true);
  dv.setInt16(70, 16, true); // float32
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, spacing[0], true);
  dv.setFloat32(84, spacing[1], true);
  dv.setFloat32(88, spacing[2], true);
  dv.setFloat32(108, voxOffset, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  dv.setUint8(123, xyztUnits);
  dv.setInt16(252, 0, true); // qform
  dv.setInt16(254, 1, true); // sform
  dv.setFloat32(280, spacing[0], true);
  dv.setFloat32(300, spacing[1], true);
  dv.setFloat32(320, spacing[2], true);
  // magic "n+1\0"
  dv.setUint8(344, 0x6e);
  dv.setUint8(345, 0x2b);
  dv.setUint8(346, 0x31);
  dv.setUint8(347, 0x00);
  for (let i = 0; i < total; i += 1) {
    dv.setFloat32(voxOffset + i * 4, data[i], true);
  }
  return new File([buf], "scan.nii", { type: "application/octet-stream" });
}

function makeNifti2(dims, frames, data, { voxOffset = 544, xyztUnits = 10, spacing = [1, 1, 2] } = {}) {
  const volSize = dims[0] * dims[1] * dims[2];
  const total = volSize * frames;
  const buf = new ArrayBuffer(voxOffset + total * 4);
  const dv = new DataView(buf);
  dv.setInt32(0, 540, true);
  // magic "n+2\0\r\n\x1a\n"
  const magic = [0x6e, 0x2b, 0x32, 0x00, 0x0d, 0x0a, 0x1a, 0x0a];
  magic.forEach((b, i) => dv.setUint8(4 + i, b));
  dv.setInt16(12, 16, true); // float32
  dv.setInt16(14, 32, true);
  dv.setBigInt64(16, BigInt(frames > 1 ? 4 : 3), true);
  dv.setBigInt64(24, BigInt(dims[0]), true);
  dv.setBigInt64(32, BigInt(dims[1]), true);
  dv.setBigInt64(40, BigInt(dims[2]), true);
  dv.setBigInt64(48, BigInt(frames), true);
  dv.setFloat64(104, 1, true);
  dv.setFloat64(112, spacing[0], true);
  dv.setFloat64(120, spacing[1], true);
  dv.setFloat64(128, spacing[2], true);
  dv.setBigInt64(168, BigInt(voxOffset), true);
  dv.setFloat64(176, 1, true);
  dv.setFloat64(184, 0, true);
  dv.setInt32(344, 0, true); // qform
  dv.setInt32(348, 1, true); // sform
  dv.setFloat64(400, spacing[0], true);
  dv.setFloat64(440, spacing[1], true);
  dv.setFloat64(480, spacing[2], true);
  dv.setInt32(500, xyztUnits, true);
  for (let i = 0; i < total; i += 1) {
    dv.setFloat32(voxOffset + i * 4, data[i], true);
  }
  return new File([buf], "scan_nifti2.nii", { type: "application/octet-stream" });
}

test("analyze decodes NIfTI-1 and NIfTI-2 4D multi-echo volumes, masks, and exports finite maps", async () => {
  const dims = [2, 2, 1];
  const tesMs = [2, 4, 6, 8, 10, 12];
  const frames = tesMs.length;
  const volSize = 4;
  const rates = [50, 100, 200, 300];
  const arr = new Float32Array(volSize * frames);
  for (let v = 0; v < volSize; v += 1) {
    for (let e = 0; e < frames; e += 1) {
      arr[e * volSize + v] = 800 * Math.exp(-rates[v] * (tesMs[e] / 1000));
    }
  }
  const maskArr = new Float32Array([1, 1, 2, 2]);
  const n1 = makeNifti1(dims, frames, arr);
  const maskFile = makeNifti1(dims, 1, maskArr);

  const out1 = await analyze(
    { image: [n1], mask: [maskFile] },
    { echoTimesMs: tesMs.join(", "), model: "sqexp", licCalibration: "hernando_2023_30t" }
  );
  assert.ok(out1.images.r2star_s1);
  assert.ok(out1.images.t2star_ms);
  assert.ok(out1.images.noise_floor);
  assert.ok(out1.images.lic_mg_g);
  assert.ok(out1.images.usable_mask);
  assert.ok(out1.images.validity_mask);
  assert.equal(out1.tables.metrics.rows.length, 3); // whole_mask + roi_1 + roi_2
  assert.equal(out1.tables.metrics.plots.length, 2);

  // NIfTI-2 roundtrip
  const n2 = makeNifti2(dims, frames, arr);
  const out2 = await analyze(
    { image: [n2] },
    { echoTimesMs: tesMs.join(", "), model: "truncation", licCalibration: "none" }
  );
  assert.ok(out2.images.echoes_used);
  assert.equal(out2.images.lic_mg_g, undefined);
  assert.ok(Math.abs(out2.details.wholeSummary.r2starS1.median - 150) < 1e-2);
});

test("analyze accepts xyzt_units=0 with mm warning, rejects invalid unit codes, vox_offset, 3D volumes, and oversized headers", async () => {
  const tesMs = [2, 4, 6, 8];
  const arr = new Float32Array(2 * 2 * 1 * 4);
  for (let e = 0; e < 4; e += 1) {
    for (let v = 0; v < 4; v += 1) {
      arr[e * 4 + v] = 500 * Math.exp(-80 * (tesMs[e] / 1000));
    }
  }
  const badOffset = makeNifti1([2, 2, 1], 4, arr, { voxOffset: 348 });
  await assert.rejects(
    analyze({ image: [badOffset] }, { echoTimesMs: "2, 4, 6, 8", model: "mono_exp" }),
    /vox_offset/i
  );

  // xyzt_units=0 is accepted assuming millimetres and warned in report + provenance
  const unitless = makeNifti1([2, 2, 1], 4, arr, { xyztUnits: 0 });
  const unitlessOut = await analyze({ image: [unitless] }, { echoTimesMs: "2, 4, 6, 8", model: "mono_exp" });
  assert.ok(Math.abs(unitlessOut.details.wholeSummary.r2starS1.median - 80) < 0.5);
  assert.ok(unitlessOut.details.warnings.some((w) => /assumed millimetres/i.test(w)));
  assert.match(unitlessOut.note, /assumed millimetres/i);

  // Reserved invalid spatial unit code 7 is still refused
  const badUnits = makeNifti1([2, 2, 1], 4, arr, { xyztUnits: 7 });
  await assert.rejects(
    analyze({ image: [badUnits] }, { echoTimesMs: "2, 4, 6, 8", model: "mono_exp" }),
    /spatial units/i
  );

  const vol3d = makeNifti1([2, 2, 1], 1, new Float32Array(4).fill(100));
  await assert.rejects(
    analyze({ image: [vol3d] }, { echoTimesMs: "2, 4, 6, 8", model: "mono_exp" }),
    /4D multi-echo/i
  );

  // Oversized volume (> 32M samples) states the 32M limit and suggests cropping
  const hugeAb = await makeNifti1([2, 2, 1], 4, arr).arrayBuffer();
  const dvHuge = new DataView(hugeAb);
  dvHuge.setInt16(42, 256, true);
  dvHuge.setInt16(44, 256, true);
  dvHuge.setInt16(46, 144, true);
  dvHuge.setInt16(48, 5, true);
  await assert.rejects(
    analyze({ image: [new File([hugeAb], "huge.nii")] }, { echoTimesMs: "2, 4, 6, 8, 10", model: "mono_exp" }),
    /32M.*crop/i
  );
});
