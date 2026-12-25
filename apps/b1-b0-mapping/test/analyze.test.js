import assert from "node:assert/strict";
import test from "node:test";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { analyze } from "../src/analyze.js";

const AFFINE = [
  [2, 0, 0, 0],
  [0, 2, 0, 0],
  [0, 0, 2, 0],
  [0, 0, 0, 1],
];

function makeNiftiFile(name, dims, data) {
  const bytes = writeNiftiVolume({ dims, affine: AFFINE, data: Float32Array.from(data) }, name);
  return new File([bytes], name, { type: "application/octet-stream" });
}

test("app analyze() computes AFI B1+, exports finite float32 maps and binary usable_mask, and rejects mismatched grids", async () => {
  const dims = [6, 6, 4];
  const n = 6 * 6 * 4;
  const s1 = new Float32Array(n).fill(1000);
  const s2 = new Float32Array(n).fill((1000 * 7) / 11); // exact B1+ = 1.0 at FA=60deg, TR2/TR1=5
  s2[0] = 1500; // out of domain

  const f1 = makeNiftiFile("tr1.nii", dims, s1);
  const f2 = makeNiftiFile("tr2.nii", dims, s2);

  const out = await analyze(
    { primary: [f1], secondary: [f2] },
    { mode: "b1_afi", nominalFlipDeg: 60, tr1Ms: 20, tr2Ms: 100, smoothingFwhmMm: 0, maskThresholdFraction: 0.1 }
  );

  assert.equal(out.details.summary.validVoxels, n - 1);
  assert.equal(out.details.summary.outOfDomainVoxels, 1);
  assert.ok(Math.abs(out.details.summary.primaryMedian - 1.0) < 1e-5);
  assert.equal(out.images.usable_mask.preview.data[0], 0);
  assert.equal(out.images.validity_mask.preview.data[0], 2);
  assert.equal(out.images.b1_relative.preview.data[0], 0);

  // Mismatched grid is rejected cleanly
  const bad = makeNiftiFile("tr2_wrong.nii", [4, 4, 4], new Float32Array(64).fill(500));
  await assert.rejects(
    analyze({ primary: [f1], secondary: [bad] }, { mode: "b1_afi", nominalFlipDeg: 60, tr1Ms: 20, tr2Ms: 100 }),
    /Image grids differ/i
  );
});

test("app analyze() computes dual-echo B0 Hz & ppm maps with Siemens signed phase auto-detection", async () => {
  const dims = [8, 8, 4];
  const n = 8 * 8 * 4;
  // +20 Hz at deltaTE = 2.5 ms -> dphi = 2*pi*20*0.0025 = 0.314159 rad -> Siemens signed = 0.314159 * 4096 / pi = 409.6
  const pd = new Float32Array(n).fill(410);
  pd[0] = -4096; // outside magnitude mask, spans full signed 12-bit range
  pd[1] = 4094;
  const mag = new Float32Array(n).fill(500);
  mag[0] = 0;
  mag[1] = 0;

  const out = await analyze(
    { primary: [makeNiftiFile("pd.nii", dims, pd)], magnitude: [makeNiftiFile("mag.nii", dims, mag)] },
    {
      mode: "b0_dual_echo",
      deltaTeMs: 2.5,
      fieldStrengthT: 3,
      phaseUnits: "auto",
      unwrapMethod: "none",
      smoothingFwhmMm: 0,
      maskThresholdFraction: 0.1,
    }
  );
  assert.equal(out.details.resolvedPhaseUnits, "siemens_signed");
  const expectedHz = (410 * Math.PI) / 4096 / (2 * Math.PI * 0.0025);
  assert.ok(Math.abs(out.details.summary.primaryMedian - expectedHz) < 1e-4);
  assert.ok(out.images.b0_hz && out.images.b0_ppm && out.images.unwrapped_phase_rad && out.images.usable_mask);
});

test("app analyze() rejects malformed vox_offset and dim[4]=0, and supports 2D dim[3]=0 and NIfTI-2", async () => {
  const dims = [4, 4, 2];
  const n = 32;
  const baseBytes = new Uint8Array(writeNiftiVolume({ dims, affine: AFFINE, data: new Float32Array(n).fill(1000) }, "a.nii"));
  const s2File = makeNiftiFile("b.nii", dims, new Float32Array(n).fill((1000 * 7) / 11));

  // Malformed vox_offset = 348 (< 352 for single-file NIfTI-1) must be rejected
  const badOffset = new Uint8Array(baseBytes);
  new DataView(badOffset.buffer).setFloat32(108, 348, true);
  await assert.rejects(
    analyze({ primary: [new File([badOffset], "bad_off.nii")], secondary: [s2File] }, { mode: "b1_afi" }),
    /Invalid NIfTI vox_offset/i
  );

  // Malformed 4D header with dim[0]=4, dim[4]=0 must be rejected
  const bad4d = new Uint8Array(baseBytes);
  const dv4 = new DataView(bad4d.buffer);
  dv4.setInt16(40, 4, true);
  dv4.setInt16(48, 0, true);
  await assert.rejects(
    analyze({ primary: [new File([bad4d], "bad_4d.nii")], secondary: [s2File] }, { mode: "b1_afi" }),
    /Invalid 4th dimension/i
  );

  // Valid 2D NIfTI-1 with dim[0]=2 and unused dim[3]=0 succeeds
  const d2 = [4, 4, 1];
  const p2Bytes = new Uint8Array(writeNiftiVolume({ dims: d2, affine: AFFINE, data: new Float32Array(16).fill(0.4) }, "p2.nii"));
  const dv2 = new DataView(p2Bytes.buffer);
  dv2.setInt16(40, 2, true);
  dv2.setInt16(46, 0, true);
  const out2d = await analyze(
    { primary: [new File([p2Bytes], "p2.nii")] },
    { mode: "b0_dual_echo", deltaTeMs: 2.5, fieldStrengthT: 3, unwrapMethod: "none", smoothingFwhmMm: 0 }
  );
  assert.equal(out2d.details.summary.validVoxels, 16);

  // Valid NIfTI-2 3D volume succeeds
  const n2Bytes = new Uint8Array(
    writeNiftiVolume({ dims, affine: AFFINE, data: new Float32Array(n).fill(0.25), version: 2 }, "n2.nii")
  );
  const outN2 = await analyze(
    { primary: [new File([n2Bytes], "n2.nii")] },
    { mode: "b0_dual_echo", deltaTeMs: 2.5, fieldStrengthT: 3, unwrapMethod: "none", smoothingFwhmMm: 0 }
  );
  assert.equal(outN2.details.summary.validVoxels, n);

  // Oversized header (> 32M voxels) names the 32M limit and suggests cropping
  const hugeBytes = new Uint8Array(baseBytes);
  const dvHuge = new DataView(hugeBytes.buffer);
  dvHuge.setInt16(40, 4, true);
  dvHuge.setInt16(42, 256, true);
  dvHuge.setInt16(44, 256, true);
  dvHuge.setInt16(46, 144, true);
  dvHuge.setInt16(48, 5, true);
  await assert.rejects(
    analyze({ primary: [new File([hugeBytes], "huge.nii")] }, { mode: "b0_dual_echo" }),
    /32M.*crop/i
  );
});
