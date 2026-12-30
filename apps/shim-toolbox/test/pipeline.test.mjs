import assert from "node:assert/strict";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import {
  parseNiftiVolumeHeader,
  writeNiftiVolume,
} from "@neurodesk/webapp-components/file-io/nifti-volume";
import { computeSphericalHarmonicsBasis, generateMeshgrid } from "@neurodesk/shim-toolbox";
import { parseIsocenterInput, parseOrdersPreset, runShimPipeline } from "../src/pipeline.js";

function toArrayBuffer(bytes) {
  return bytes instanceof ArrayBuffer
    ? bytes
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function makeNiftiBuf(data, dims, affine, extra = {}) {
  const bytes = writeNiftiVolume({
    data: Float32Array.from(data),
    dims,
    affine,
    ...extra,
  });
  return toArrayBuffer(bytes);
}

function make4dNiftiBuf(frames, dims, affine) {
  const [nx, ny, nz] = dims;
  const nt = frames.length;
  const volSize = nx * ny * nz;
  const headerSize = 352;
  const buf = new ArrayBuffer(headerSize + volSize * nt * 4);
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, 4, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, nt, true);
  for (let i = 5; i < 8; i += 1) view.setInt16(40 + i * 2, 1, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, Math.hypot(affine[0][0], affine[1][0], affine[2][0]), true);
  view.setFloat32(84, Math.hypot(affine[0][1], affine[1][1], affine[2][1]), true);
  view.setFloat32(88, Math.hypot(affine[0][2], affine[1][2], affine[2][2]), true);
  view.setFloat32(108, headerSize, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setUint8(123, 2);
  view.setInt16(252, 0, true);
  view.setInt16(254, 1, true);
  for (let c = 0; c < 4; c += 1) {
    view.setFloat32(280 + c * 4, affine[0][c], true);
    view.setFloat32(296 + c * 4, affine[1][c], true);
    view.setFloat32(312 + c * 4, affine[2][c], true);
  }
  new Uint8Array(buf, 344, 4).set([0x6e, 0x2b, 0x31, 0x00]);
  let off = headerSize;
  for (const frame of frames) {
    for (let i = 0; i < volSize; i += 1) {
      view.setFloat32(off, frame[i], true);
      off += 4;
    }
  }
  return buf;
}

test("runShimPipeline shims pre-computed Hz and rad/s fieldmaps and exports valid NIfTI/TXT/TSV/JSON", async () => {
  const dims = [10, 10, 6];
  const affine = [
    [3, 0, 0, -13.5],
    [0, 3, 0, -13.5],
    [0, 0, 4, -10],
    [0, 0, 0, 1],
  ];
  const { x, y, z } = generateMeshgrid(dims, affine);
  const basis = computeSphericalHarmonicsBasis(x, y, z, [0, 1, 2], { manufacturer: "SIEMENS" });
  const trueCoefs = [18.0, -90.0, 65.0, -40.0, 250.0, -140.0, 110.0, 80.0, -60.0];

  const n = dims[0] * dims[1] * dims[2];
  const fmapHz = new Float64Array(n);
  const fmapRads = new Float64Array(n);
  const mask = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let v = 0;
    for (let c = 0; c < basis.length; c += 1) v -= basis[c][i] * trueCoefs[c];
    fmapHz[i] = v;
    fmapRads[i] = v * 2 * Math.PI;
    if (Math.hypot(x[i], y[i], z[i]) <= 12) mask[i] = 1;
  }

  const hzResult = await runShimPipeline({
    files: {
      fmap: { name: "fmap_hz.nii", buffer: makeNiftiBuf(fmapHz, dims, affine) },
      mask: { name: "mask.nii", buffer: makeNiftiBuf(mask, dims, affine) },
    },
    params: {
      inputMode: "fieldmap_hz",
      shimMode: "volume",
      ordersPreset: "0,1,2",
      scannerPreset: "siemens_prisma_fit",
      optimizerMethod: "lin_lsq",
      maskDilationKernel: "sphere",
      maskDilationSize: 3,
    },
  });

  assert.ok(hzResult.summary.metrics.overall.unshimmed.rmse > 10);
  assert.ok(hzResult.summary.metrics.overall.shimmed.rmse < 1e-4);
  assert.ok(hzResult.summary.metrics.overall.rmseReductionPct > 99.99);
  for (let c = 0; c < trueCoefs.length; c += 1) {
    assert.ok(Math.abs(hzResult.summary.sliceCoefs[0][c] - trueCoefs[c]) < 1e-3);
  }

  const rawShim = gunzipSync(Buffer.from(hzResult.artifacts.shimmed_b0_masked.bytes));
  assert.equal(rawShim.readInt32LE(0), 348);

  const radsResult = await runShimPipeline({
    files: {
      fmap: { name: "fmap_rads.nii", buffer: makeNiftiBuf(fmapRads, dims, affine) },
      mask: { name: "mask.nii", buffer: makeNiftiBuf(mask, dims, affine) },
    },
    params: {
      inputMode: "fieldmap_rads",
      shimMode: "volume",
      ordersPreset: "0,1,2",
      scannerPreset: "siemens_prisma_fit",
      optimizerMethod: "lin_lsq",
      maskDilationKernel: "sphere",
      maskDilationSize: 3,
    },
  });

  for (let c = 0; c < trueCoefs.length; c += 1) {
    assert.ok(Math.abs(radsResult.summary.sliceCoefs[0][c] - hzResult.summary.sliceCoefs[0][c]) < 1e-3);
  }
});

test("runShimPipeline unwraps dual-echo phase and preserves already-unwrapped phase in unwrapMethod=none", async () => {
  const dims = [10, 10, 6];
  const affine = [
    [2, 0, 0, -9],
    [0, 2, 0, -9],
    [0, 0, 4, -10],
    [0, 0, 0, 1],
  ];
  const { x, y, z } = generateMeshgrid(dims, affine);
  const n = dims[0] * dims[1] * dims[2];
  const deltaTeS = 0.00246;
  const phaseRad = new Float64Array(n);
  const mag = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const inside = Math.hypot(x[i], y[i], z[i]) <= 8;
    mag[i] = inside ? 1000 : 10;
    const b0Hz = inside ? 30 + 1.5 * x[i] - 2.0 * y[i] + 1.2 * z[i] : 0;
    phaseRad[i] = b0Hz * 2 * Math.PI * deltaTeS;
  }

  const res = await runShimPipeline({
    files: {
      fmap: { name: "phasediff.nii", buffer: makeNiftiBuf(phaseRad, dims, affine) },
      target: { name: "mag.nii", buffer: makeNiftiBuf(mag, dims, affine) },
    },
    params: {
      inputMode: "dual_echo_phase",
      deltaTeMs: 2.46,
      unwrapMethod: "laplacian_congruent",
      shimMode: "ascending",
      ordersPreset: "0,1",
      scannerPreset: "siemens_prisma_fit",
      optimizerMethod: "lin_lsq",
      phaseUnits: "radians",
    },
  });

  assert.equal(res.summary.slices.length, dims[2]);
  assert.ok(res.summary.metrics.overall.shimmed.rmse < res.summary.metrics.overall.unshimmed.rmse * 0.05);
  assert.deepEqual(parseOrdersPreset("0,1,2"), [0, 1, 2]);
  assert.deepEqual(parseOrdersPreset("none"), []);

  // Regression #5: 4-radian unwrapped phase at deltaTE = 10 ms MUST yield +63.662 Hz (NOT -36.338 Hz!)
  const unwrapped4Rad = new Float64Array(n).fill(4.0);
  const fullMask = new Float64Array(n).fill(1);
  const resNone = await runShimPipeline({
    files: {
      fmap: { name: "unwrapped.nii", buffer: makeNiftiBuf(unwrapped4Rad, dims, affine) },
      mask: { name: "mask.nii", buffer: makeNiftiBuf(fullMask, dims, affine) },
    },
    params: {
      inputMode: "dual_echo_phase",
      deltaTeMs: 10.0,
      unwrapMethod: "none",
      shimMode: "volume",
      ordersPreset: "0",
      scannerPreset: "generic_unconstrained",
      optimizerMethod: "lin_lsq",
      phaseUnits: "radians",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  const expectedHz = 4.0 / (2 * Math.PI * 0.01);
  assert.ok(
    Math.abs(resNone.summary.metrics.overall.unshimmed.mean - expectedHz) < 1e-3,
    `expected +${expectedHz.toFixed(3)} Hz, got ${resNone.summary.metrics.overall.unshimmed.mean}`
  );
  assert.ok(Math.abs(resNone.summary.sliceCoefs[0][0] - expectedHz) < 1e-3);

  // Round-2 Blocker #3: constant 4-radian field at ΔTE=10ms, mask [1,0,1,0] across 4 slices,
  // 2-slice target at 2x spacing must preserve NaN outside unwrapMask -> +63.662 Hz (NOT 31.831 Hz!)
  const d4 = [4, 4, 4];
  const aff4 = [
    [3, 0, 0, 0],
    [0, 3, 0, 0],
    [0, 0, 4, 0],
    [0, 0, 0, 1],
  ];
  const t2Dims = [4, 4, 2];
  const t2Aff = [
    [3, 0, 0, 0],
    [0, 3, 0, 0],
    [0, 0, 8, 2],
    [0, 0, 0, 1],
  ];
  const ph4 = new Float64Array(4 * 4 * 4).fill(4.0);
  const altMask = new Float64Array(4 * 4 * 4);
  for (let k = 0; k < 4; k += 1) {
    if (k === 0 || k === 2) {
      for (let i = 0; i < 16; i += 1) altMask[k * 16 + i] = 1;
    }
  }
  const resCrossGrid = await runShimPipeline({
    files: {
      fmap: { name: "ph4.nii", buffer: makeNiftiBuf(ph4, d4, aff4) },
      target: { name: "t2.nii", buffer: makeNiftiBuf(new Float64Array(4 * 4 * 2).fill(1), t2Dims, t2Aff) },
      mask: { name: "altmask.nii", buffer: makeNiftiBuf(altMask, d4, aff4) },
    },
    params: {
      inputMode: "dual_echo_phase",
      deltaTeMs: 10.0,
      unwrapMethod: "none",
      shimMode: "volume",
      ordersPreset: "0",
      scannerPreset: "generic_unconstrained",
      optimizerMethod: "lin_lsq",
      phaseUnits: "radians",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  assert.ok(
    Math.abs(resCrossGrid.summary.sliceCoefs[0][0] - expectedHz) < 1e-3,
    `cross-grid phase expected ${expectedHz.toFixed(3)} Hz, got ${resCrossGrid.summary.sliceCoefs[0][0]}`
  );

  // Provenance: no magnitude and no mask must record maskSource='full_fov_finite' and autoMaskThreshold
  const resNoMag = await runShimPipeline({
    files: {
      fmap: { name: "ph4_nomag.nii", buffer: makeNiftiBuf(ph4, d4, aff4) },
    },
    params: {
      inputMode: "dual_echo_phase",
      deltaTeMs: 10.0,
      unwrapMethod: "none",
      shimMode: "volume",
      ordersPreset: "0",
      scannerPreset: "generic_unconstrained",
      phaseUnits: "radians",
      autoMaskThreshold: 0.2,
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  const provNoMag = JSON.parse(resNoMag.artifacts.coefficients_json.text).provenance;
  assert.equal(provNoMag.maskSource, "full_fov_finite");
  assert.equal(provNoMag.autoMaskThreshold, 0.2);

  // BIDS mismatched target isocenter must throw
  await assert.rejects(
    () =>
      runShimPipeline({
        files: {
          fmap: {
            name: "f.nii",
            buffer: makeNiftiBuf(ph4, d4, aff4),
            sidecar: { PatientPosition: "HFS", TablePosition: [0, 0, -50] },
          },
          target: {
            name: "t.nii",
            buffer: makeNiftiBuf(new Float64Array(4 * 4 * 4).fill(1), d4, aff4),
            sidecar: { PatientPosition: "HFS", TablePosition: [0, 0, -100] },
          },
        },
        params: { inputMode: "fieldmap_hz", shimMode: "volume", ordersPreset: "0" },
      }),
    /isocenter/i
  );
});

test("NIfTI-2 round-trip, qform-only preservation, multi-frame rejection, BIDS metadata, and dual-coil exports", async () => {
  const dims = [6, 6, 4];
  const affine = [
    [3, 0, 0, -7.5],
    [0, 3, 0, -7.5],
    [0, 0, 4, -6],
    [0, 0, 0, 1],
  ];
  const n = dims[0] * dims[1] * dims[2];
  const fmap = new Float64Array(n).fill(22.5);
  const mask = new Float64Array(n).fill(1);

  // Regression #9: NIfTI-2 input must round-trip cleanly as NIfTI-2 output
  const nifti2Buf = makeNiftiBuf(fmap, dims, affine, { version: 2 });
  const mask2Buf = makeNiftiBuf(mask, dims, affine, { version: 2 });
  const resV2 = await runShimPipeline({
    files: {
      fmap: {
        name: "fmap_v2.nii",
        buffer: nifti2Buf,
        sidecar: { PatientPosition: "HFS", TablePosition: [0, 0, -40], ImagingFrequency: 123.2 },
      },
      mask: { name: "mask_v2.nii", buffer: mask2Buf },
    },
    params: {
      inputMode: "fieldmap_hz",
      shimMode: "volume",
      ordersPreset: "0",
      scannerPreset: "siemens_prisma_fit",
      optimizerMethod: "lin_lsq",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  const outV2 = gunzipSync(Buffer.from(resV2.artifacts.shimmed_b0_masked.bytes));
  const outV2Hdr = parseNiftiVolumeHeader(outV2);
  assert.equal(outV2Hdr.version, 2);
  assert.deepEqual(resV2.summary.isocenter, [0, 0, 40]);
  assert.equal(resV2.summary.isocenterSource, "bids_sidecar");
  const prov = JSON.parse(resV2.artifacts.coefficients_json.text).provenance;
  assert.equal(prov.fmapNiftiVersion, 2);
  assert.equal(prov.isocenterSource, "bids_sidecar");

  // Regression #9: qform-only input preserves qform_code > 0 and sform_code == 0
  const qformOnlyBuf = makeNiftiBuf(fmap, dims, affine, {
    transforms: {
      qformCode: 1,
      sformCode: 0,
      pixdim0: 1,
      pixDims: [3, 3, 4],
      quaternB: 0,
      quaternC: 0,
      quaternD: 0,
      qoffsetX: -7.5,
      qoffsetY: -7.5,
      qoffsetZ: -6,
      srowX: [0, 0, 0, 0],
      srowY: [0, 0, 0, 0],
      srowZ: [0, 0, 0, 0],
      xyztUnits: 2,
    },
  });
  const resQ = await runShimPipeline({
    files: {
      fmap: { name: "qform_only.nii", buffer: qformOnlyBuf },
      mask: { name: "mask.nii", buffer: makeNiftiBuf(mask, dims, affine) },
    },
    params: {
      inputMode: "fieldmap_hz",
      shimMode: "volume",
      ordersPreset: "0",
      scannerPreset: "generic_unconstrained",
      optimizerMethod: "lin_lsq",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  const outQ = parseNiftiVolumeHeader(gunzipSync(Buffer.from(resQ.artifacts.shimmed_b0_masked.bytes)));
  assert.equal(outQ.transforms.qformCode, 1);
  assert.equal(outQ.transforms.sformCode, 0);

  // Regression #11: multi-frame precomputed fieldmap_hz must be rejected explicitly
  const buf4d = make4dNiftiBuf([fmap, fmap], dims, affine);
  await assert.rejects(
    () =>
      runShimPipeline({
        files: { fmap: { name: "fmap4d.nii", buffer: buf4d } },
        params: { inputMode: "fieldmap_hz", shimMode: "volume", ordersPreset: "0" },
      }),
    /must be 3D/i
  );

  // Regression #10: combined custom coil + scanner SH with separate constraints exports 2 per-coil TXT files
  const custom4d = make4dNiftiBuf([new Float64Array(n).fill(1), new Float64Array(n).fill(2)], dims, affine);
  const resDual = await runShimPipeline({
    files: {
      fmap: { name: "fmap.nii", buffer: makeNiftiBuf(fmap, dims, affine) },
      mask: { name: "mask.nii", buffer: makeNiftiBuf(mask, dims, affine) },
      customCoil: { name: "coil4d.nii", buffer: custom4d },
      customCoilConstraints: {
        name: "custom.json",
        text: JSON.stringify({
          name: "MyArray",
          coef_channel_minmax: { coil: [[-2, 2], [-2, 2]] },
          coef_sum_max: 2.5,
          Units: "A",
        }),
      },
      scannerConstraints: {
        name: "scanner.json",
        text: JSON.stringify({
          name: "CustomScanner",
          coef_channel_minmax: { 0: [[-50, 50]] },
          coef_sum_max: null,
        }),
      },
    },
    params: {
      inputMode: "fieldmap_hz",
      shimMode: "volume",
      ordersPreset: "0",
      scannerPreset: "siemens_prisma_fit",
      optimizerMethod: "quad_prog",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  assert.equal(resDual.artifacts.per_coil_txt.length, 2);
  assert.equal(resDual.artifacts.per_coil_txt[0].name, "coefs_coil0_MyArray.txt");
  assert.equal(resDual.artifacts.per_coil_txt[1].name, "coefs_coil1_CustomScanner.txt");
  assert.deepEqual(parseIsocenterInput("1, -2.5, 3"), [1, -2.5, 3]);
  assert.throws(() => parseIsocenterInput("1, 2"), /three/i);
});
