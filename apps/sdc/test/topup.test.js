import { test } from "node:test";
import assert from "node:assert/strict";
import { cropOutput, meanVolumes, topupInput, topupOutputNames, topupProgress, topupProvenance, topupSidecar } from "../src/topup.js";

const input = (direction, readout, used, value, dims = [3, 2, 1]) => {
  const voxels = dims[0] * dims[1] * dims[2];
  return {
    dims,
    used,
    sidecar: { PhaseEncodingDirection: direction, TotalReadoutTime: readout },
    b0s: Float32Array.from({ length: voxels * used }, (_, k) => value + Math.floor(k / voxels)),
  };
};

test("topup gets every b = 0 volume of image 1, then image 2, padded to even dimensions", () => {
  const run = topupInput([input("j-", 0.05, 2, 10), input("j", 0.06, 1, 20)]);
  assert.deepEqual(run.dims, [4, 2, 2, 3]);
  assert.deepEqual(run.pad, [1, 0, 1]);
  assert.deepEqual(run.frames, [2, 1]);
  assert.equal(run.acqparams, "0 -1 0 0.05\n0 -1 0 0.05\n0 1 0 0.06\n");
  // Volume 1 (image 1's second b0) is 11 everywhere, padding included.
  assert.deepEqual([...run.data.subarray(16, 32)], new Array(16).fill(11));
  assert.equal(run.data[32], 20);
  const cropped = cropOutput(run.data, run, 3);
  assert.equal(cropped.length, 18);
  assert.deepEqual([...meanVolumes(cropped, 6, 0, 2)], new Array(6).fill(10.5));
});

test("topup refuses phase encoding along k", () => {
  assert.throws(() => topupInput([input("k", 0.05, 1, 1), input("k-", 0.05, 1, 1)]), /along i or j/);
});

test("progress counts b02b0's nine resolution levels", () => {
  assert.deepEqual(topupProgress(0), { message: "topup: resolution level 1 of 9", fraction: 0 });
  assert.equal(topupProgress(9).message, "topup: resolution level 9 of 9");
  assert.ok(topupProgress(9).fraction < 1);
});

test("outputs, provenance and sidecar name the method, licence and padding", () => {
  const names = topupOutputNames("sub-01_dir-AP_dwi.nii.gz", "sub-01_dir-PA_epi.nii.gz");
  assert.equal(names.field, "sub-01_dir-AP_fieldmap.nii.gz");
  assert.equal(names.corrected2, "sub-01_dir-PA_desc-topupQC_b0.nii.gz");
  assert.equal(names.fieldcoef, "sub-01_dir-AP_desc-topup_fieldcoef.nii.gz");
  const provenance = topupProvenance({ reference: "a", volumes: [2, 1], pad: [0, 0, 1], threads: 8, phaseEncodingDirection: "j-", totalReadoutTime: 0.05 });
  assert.equal(provenance.method, "topup-rs-2203.5-port");
  assert.match(provenance.licence, /non-commercial/);
  const sidecar = topupSidecar({ image1: "a", image2: "b", phaseEncodingDirection: "j-", totalReadoutTime: 0.05, volumes: [2, 1], pad: [0, 0, 1] });
  assert.equal(sidecar.Units, "Hz");
  assert.match(sidecar.Description, /FSL licence, non-commercial use only/);
  assert.match(sidecar.Description, /axes k by repeating/);
});
