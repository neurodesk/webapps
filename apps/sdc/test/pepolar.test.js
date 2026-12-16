import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePepolarProgress, pepolarInput, pepolarOutputNames, pepolarProvenance, pepolarSidecar } from "../src/pepolar.js";

const input = (direction, readout, used, value, dims = [3, 2, 1]) => {
  const voxels = dims[0] * dims[1] * dims[2];
  return {
    dims,
    used,
    sidecar: { PhaseEncodingDirection: direction, TotalReadoutTime: readout },
    mean: Float64Array.from({ length: voxels }, (_, k) => value + k),
  };
};

test("pepolarInput stacks the two b = 0 means without padding odd dimensions", () => {
  const run = pepolarInput([input("j-", 0.05, 13, 10), input("j", 0.06, 8, 20)], [{ readout: 0.05, source: "sidecar" }, { readout: 0.06, source: "sidecar" }]);
  assert.deepEqual(run.dims, [3, 2, 1, 2]);
  assert.deepEqual(run.averaged, [13, 8]);
  assert.equal(run.acqparams, "0 -1 0 0.05\n0 1 0 0.06\n");
  assert.deepEqual([...run.data.subarray(0, 6)], [10, 11, 12, 13, 14, 15]);
  assert.deepEqual([...run.data.subarray(6, 12)], [20, 21, 22, 23, 24, 25]);
});

test("parsePepolarProgress matches the solver's level start lines and ignores step/done lines", () => {
  assert.equal(parsePepolarProgress("level 1/7: step 1, objective 12.3456"), null);
  assert.equal(parsePepolarProgress("level 1/7: done after 3 steps, objective 12.3456 to 9.0123"), null);
  assert.equal(parsePepolarProgress("resampling"), null);
  assert.deepEqual(parsePepolarProgress("level 1/7: knots 20 mm, smoothing 8 mm, every 2x2x2 voxels"), {
    level: 1,
    total: 7,
    message: "B-spline PE-polar: level 1 of 7",
    fraction: 0,
  });
  const last = parsePepolarProgress("level 7/7: knots 4 mm, smoothing 0 mm, every 1x1x1 voxels");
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
    averaged: [13, 8],
    threads: 4,
    phaseEncodingDirection: "j-",
    readouts: [{ readout: 0.05, source: "sidecar" }, { readout: 0.06, source: "sidecar" }],
  });
  assert.equal(provenance.totalReadoutTime, 0.05);
  assert.deepEqual(provenance.totalReadoutTimes, [0.05, 0.06]);
  assert.deepEqual(provenance.totalReadoutTimeSources, ["sidecar", "sidecar"]);
  assert.equal(provenance.method, "pepolar-bspline-clean-room");
  assert.deepEqual(provenance.averaged, [13, 8]);
  assert.equal(provenance.threads, 4);
  const sidecar = pepolarSidecar({
    image1: "a",
    image2: "b",
    phaseEncodingDirection: "j-",
    readouts: [{ readout: 0.05, source: "sidecar" }, { readout: 0.06, source: "sidecar" }],
    averaged: [13, 8],
  });
  assert.equal(sidecar.TotalReadoutTimeSource, "sidecar");
  const assumed = pepolarSidecar({
    image1: "a",
    image2: "b",
    phaseEncodingDirection: "j-",
    readouts: [{ readout: 0.05, source: "default" }, { readout: 0.05, source: "default" }],
    averaged: [13, 8],
  });
  assert.equal(assumed.TotalReadoutTimeSource, "default");
  assert.match(assumed.Description, /default 0.05 s was used/);
  assert.equal(sidecar.Units, "Hz");
  assert.match(sidecar.Description, /Andersson, Skare & Ashburner 2003/);
  assert.match(sidecar.Description, /Apache-2\.0/);
  assert.match(sidecar.Description, /averaged from 13 and 8/);
});
