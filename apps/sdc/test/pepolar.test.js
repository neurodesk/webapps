import { test } from "node:test";
import assert from "node:assert/strict";
import { meanVolumes, parsePepolarProgress, pepolarInput, pepolarOutputNames, pepolarProvenance, pepolarSidecar } from "../src/pepolar.js";

const input = (direction, readout, used, value, dims = [3, 2, 1]) => {
  const voxels = dims[0] * dims[1] * dims[2];
  return {
    dims,
    used,
    sidecar: { PhaseEncodingDirection: direction, TotalReadoutTime: readout },
    b0s: Float32Array.from({ length: voxels * used }, (_, k) => value + Math.floor(k / voxels)),
  };
};

test("pepolarInput concatenates every b = 0 volume without padding odd dimensions", () => {
  const run = pepolarInput([input("j-", 0.05, 2, 10), input("j", 0.06, 1, 20)]);
  assert.deepEqual(run.dims, [3, 2, 1, 3]);
  assert.deepEqual(run.frames, [2, 1]);
  assert.equal(run.acqparams, "0 -1 0 0.05\n0 -1 0 0.05\n0 1 0 0.06\n");
  assert.deepEqual([...run.data.subarray(0, 6)], new Array(6).fill(10));
  assert.deepEqual([...run.data.subarray(6, 12)], new Array(6).fill(11));
  assert.deepEqual([...run.data.subarray(12, 18)], new Array(6).fill(20));
  assert.deepEqual([...meanVolumes(run.data, 6, 0, 2)], new Array(6).fill(10.5));
});

test("parsePepolarProgress reads level lines and ignores other log lines", () => {
  assert.equal(parsePepolarProgress("step 1: cost = 12.3"), null);
  assert.deepEqual(parsePepolarProgress("level 1/7: knots=20mm fwhm=8mm"), {
    level: 1,
    total: 7,
    message: "B-spline PE-polar: level 1 of 7",
    fraction: 0,
  });
  const last = parsePepolarProgress("level 7/7: knots=4mm fwhm=0mm");
  assert.equal(last.message, "B-spline PE-polar: level 7 of 7");
  assert.ok(last.fraction > 0.8 && last.fraction < 1);
});

test("outputs, provenance and sidecar record the clean-room B-spline PE-polar method", () => {
  const names = pepolarOutputNames("sub-01_dir-AP_dwi.nii.gz", "sub-01_dir-PA_epi.nii.gz");
  assert.equal(names.field, "sub-01_dir-AP_fieldmap.nii.gz");
  assert.equal(names.corrected2, "sub-01_dir-PA_desc-pepolarQC_b0.nii.gz");
  assert.equal(names.fieldcoef, "sub-01_dir-AP_desc-pepolar_fieldcoef.nii.gz");
  const provenance = pepolarProvenance({
    reference: "a",
    volumes: [2, 1],
    threads: 4,
    phaseEncodingDirection: "j-",
    totalReadoutTime: 0.05,
  });
  assert.equal(provenance.method, "pepolar-bspline-clean-room");
  assert.equal(provenance.threads, 4);
  const sidecar = pepolarSidecar({
    image1: "a",
    image2: "b",
    phaseEncodingDirection: "j-",
    totalReadoutTime: 0.05,
    volumes: [2, 1],
  });
  assert.equal(sidecar.Units, "Hz");
  assert.match(sidecar.Description, /Andersson, Skare & Ashburner 2003/);
  assert.match(sidecar.Description, /Apache-2\.0/);
});
