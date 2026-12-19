import test from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";

function makeNifti1File(
  name,
  dims,
  spacing,
  dataArray,
  { datatype = 16, bitpix = null, xyztUnits = 2, voxOffset = 352, sclSlope = 1.0, sclInter = 0.0 } = {}
) {
  const bytesPerVoxel = datatype === 2 ? 1 : datatype === 4 ? 2 : datatype === 64 ? 8 : 4;
  const buf = new ArrayBuffer(voxOffset + dataArray.length * bytesPerVoxel);
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, dims.length, true);
  for (let i = 0; i < dims.length; i += 1) {
    view.setInt16(42 + i * 2, dims[i], true);
  }
  view.setInt16(70, datatype, true);
  view.setInt16(72, bitpix ?? bytesPerVoxel * 8, true);
  view.setFloat32(76, 1.0, true);
  for (let i = 0; i < spacing.length; i += 1) {
    view.setFloat32(80 + i * 4, spacing[i], true);
  }
  view.setFloat32(108, voxOffset, true);
  view.setFloat32(112, sclSlope, true);
  view.setFloat32(116, sclInter, true);
  view.setUint8(123, xyztUnits);
  view.setInt16(252, 0, true); // qform_code
  view.setInt16(254, 1, true); // sform_code
  view.setFloat32(280, spacing[0], true);
  view.setFloat32(300, spacing[1], true);
  view.setFloat32(320, spacing[2], true);
  // magic "n+1\0"
  view.setUint8(344, 0x6e);
  view.setUint8(345, 0x2b);
  view.setUint8(346, 0x31);
  view.setUint8(347, 0x00);

  const dst = new Uint8Array(buf, voxOffset);
  if (datatype === 2) {
    dst.set(Uint8Array.from(dataArray));
  } else if (datatype === 4) {
    new Int16Array(buf, voxOffset, dataArray.length).set(Int16Array.from(dataArray));
  } else if (datatype === 64) {
    new Float64Array(buf, voxOffset, dataArray.length).set(Float64Array.from(dataArray));
  } else {
    new Float32Array(buf, voxOffset, dataArray.length).set(Float32Array.from(dataArray));
  }
  return new File([buf], name, { type: "application/octet-stream" });
}

test("analyze produces identical physical volumes and laminar gradients across mm, um, and m NIfTI spatial units", async () => {
  const nx = 6;
  const ny = 6;
  const nz = 1;
  const nt = 5;
  const nVox = nx * ny * nz;
  const tsls = [0, 10, 20, 40, 80];

  const scanData = new Float32Array(nVox * nt);
  const cartData = new Uint8Array(nVox);
  const boneData = new Uint8Array(nVox);
  for (let y = 1; y <= 4; y += 1) {
    boneData[0 + nx * y] = 1;
    cartData[1 + nx * y] = 1; // Deep: T = 40 ms
    cartData[2 + nx * y] = 1; // Superficial: T = 70 ms
  }
  for (let i = 0; i < nVox; i += 1) {
    const x = i % nx;
    const T = x === 1 ? 40 : x === 2 ? 70 : 0;
    if (!T) continue;
    for (let f = 0; f < nt; f += 1) {
      scanData[f * nVox + i] = 300 * Math.exp(-tsls[f] / T);
    }
  }

  // Test equivalent physical voxel sizes (0.5 x 0.5 x 1.0 mm) encoded as mm (2), um (3), and m (1)
  const unitConfigs = [
    { xyztUnits: 2, spacing: [0.5, 0.5, 1.0] },
    { xyztUnits: 3, spacing: [500, 500, 1000] },
    { xyztUnits: 1, spacing: [0.0005, 0.0005, 0.001] },
  ];

  for (const cfg of unitConfigs) {
    const scanFile = makeNifti1File("scan.nii", [nx, ny, nz, nt], cfg.spacing, scanData, {
      datatype: 16,
      xyztUnits: cfg.xyztUnits,
    });
    const maskFile = makeNifti1File("mask.nii", [nx, ny, nz], cfg.spacing, cartData, {
      datatype: 2,
      xyztUnits: cfg.xyztUnits,
    });
    const boneFile = makeNifti1File("bone.nii", [nx, ny, nz], cfg.spacing, boneData, {
      datatype: 2,
      xyztUnits: cfg.xyztUnits,
    });

    const out = await analyze(
      { image: [scanFile], mask: [maskFile], bone_mask: [boneFile] },
      { contrast: "t1rho", timesMs: "0, 10, 20, 40, 80", model: "mono_nls", dropFirstEcho: "no", r2Threshold: 0.7 }
    );

    assert.equal(out.details.laminarApplied, true);
    const comp = out.details.compartments[0];
    // 8 voxels * 0.5 * 0.5 * 1.0 mm^3 = 2.0 mm^3 regardless of mm/um/m encoding
    assert.ok(Math.abs(comp.volumeMm3 - 2.0) < 1e-4, `units=${cfg.xyztUnits}: vol=${comp.volumeMm3}`);
    assert.ok(Math.abs(comp.deepMedianMs - 40) < 1e-3);
    assert.ok(Math.abs(comp.superficialMedianMs - 70) < 1e-3);
    assert.ok(Math.abs(comp.laminarDeltaMs - 30) < 1e-3);
    assert.ok(out.images.laminar_zone_map);
    assert.equal(out.images.laminar_zone_map.preview.labels, true);
    assert.ok(out.images.fit_status_map);
    assert.equal(out.images.fit_status_map.preview.labels, true);
  }
});

test("analyze preserves Float64 precision for scaled int16 decays and rejects mismatched bitpix", async () => {
  const nVox = 4;
  const tsls = [0, 10, 20, 40, 80];
  const slope = 1e-5;
  const inter = 1e7;
  // Raw int16 codes represent 1e7 + 0.1 * exp(-t/50), which would flatten to 1e7 in Float32
  const rawCodes = new Int16Array(nVox * tsls.length);
  for (let f = 0; f < tsls.length; f += 1) {
    const code = Math.round((0.1 * Math.exp(-tsls[f] / 50)) / slope);
    for (let i = 0; i < nVox; i += 1) rawCodes[f * nVox + i] = code;
  }
  const scaledScan = makeNifti1File("scaled.nii", [2, 2, 1, 5], [1, 1, 1], rawCodes, {
    datatype: 4,
    sclSlope: slope,
    sclInter: inter,
  });
  const maskFile = makeNifti1File("m.nii", [2, 2, 1], [1, 1, 1], new Uint8Array([1, 1, 1, 1]), { datatype: 2 });
  const out = await analyze(
    { image: [scaledScan], mask: [maskFile] },
    { contrast: "t1rho", timesMs: "0, 10, 20, 40, 80", model: "mono_offset_nls", r2Threshold: 0.99 }
  );
  assert.equal(out.details.counts.valid, 4);
  assert.ok(Math.abs(out.details.compartments[0].medianTimeMs - 50) < 0.1);

  const badBitpix = makeNifti1File("bad_bp.nii", [2, 2, 1, 4], [1, 1, 1], new Int16Array(16), {
    datatype: 4,
    bitpix: 32,
  });
  await assert.rejects(
    () => analyze({ image: [badBitpix] }, { timesMs: "0, 10, 20, 40" }),
    /bitpix/i
  );
});

test("analyze rejects malformed single-file vox_offset < 352 and mismatched frame count", async () => {
  const nVox = 8;
  const badScan = makeNifti1File("bad.nii", [2, 2, 2, 4], [1, 1, 1], new Float32Array(nVox * 4), {
    voxOffset: 348,
  });
  await assert.rejects(
    () => analyze({ image: [badScan] }, { timesMs: "0, 10, 20, 40" }),
    /vox_offset/i
  );

  const okScan = makeNifti1File("ok.nii", [2, 2, 2, 4], [1, 1, 1], new Float32Array(nVox * 4));
  await assert.rejects(
    () => analyze({ image: [okScan] }, { timesMs: "0, 10, 20" }),
    /does not match 4D scan frame count/i
  );
});
