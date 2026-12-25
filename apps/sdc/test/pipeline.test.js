import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_READOUT, affineMismatch, b0Frames, bidsStem, chosenReadout, describeGridMismatch, fieldExecution, fieldProvenance, fieldSidecar, meanFrames, outputNames, pairReadout, selectPair, sidecarReadout, voxelSizes } from "../src/pipeline.js";

const entry = (name, pe, bval = null) => ({ image: { name }, sidecar: pe ? { PhaseEncodingDirection: pe, TotalReadoutTime: 0.04 } : null, bval });

test("the DWI series is image 1, otherwise the first by name", () => {
  const [first, second] = selectPair([entry("sub-01_dir-PA_epi.nii.gz", "j"), entry("sub-01_dir-AP_dwi.nii.gz", "j-", {})]);
  assert.equal(first.image.name, "sub-01_dir-AP_dwi.nii.gz");
  assert.equal(second.image.name, "sub-01_dir-PA_epi.nii.gz");
  const [a] = selectPair([entry("b_epi.nii.gz", "j"), entry("a_epi.nii.gz", "j-")]);
  assert.equal(a.image.name, "a_epi.nii.gz");
});

test("pairs are refused unless the directions are opposite on one in-plane axis", () => {
  assert.throws(() => selectPair([entry("a.nii.gz", "j"), entry("b.nii.gz", "j")]), /opposite directions/);
  assert.throws(() => selectPair([entry("a.nii.gz", "i"), entry("b.nii.gz", "j-")]), /opposite directions/);
  assert.throws(() => selectPair([entry("a.nii.gz", "k"), entry("b.nii.gz", "k-")]), /must be i, i-, j or j-/);
  assert.throws(() => selectPair([entry("a.nii.gz", "j"), entry("b.nii.gz", null)]), /this selection has 1\. b\.nii\.gz has no sidecar/);
  assert.throws(() => selectPair([entry("a.nii.gz", "j"), entry("b.nii.gz", "j-"), entry("c.nii.gz", "j")]), /this selection has 3/);
});

test("the readout box starts from the sidecars, else 0.05 s, and keeps its source until edited", () => {
  const dims = [8, 40, 4];
  const sidecar = (fields) => ({ PhaseEncodingDirection: "j-", ...fields });
  assert.equal(DEFAULT_READOUT, 0.05);
  assert.equal(sidecarReadout(sidecar({ TotalReadoutTime: 0.04, EffectiveEchoSpacing: 0.001 }), dims), 0.04);
  assert.equal(sidecarReadout(sidecar({ EffectiveEchoSpacing: 0.001 }), dims), 0.039);
  for (const bad of [undefined, null, 0, -0.04, Infinity, NaN, "0.04"]) assert.equal(sidecarReadout(sidecar({ TotalReadoutTime: bad }), dims), null);
  assert.deepEqual(pairReadout([sidecar({ TotalReadoutTime: 0.04 }), sidecar({ TotalReadoutTime: 0.04 })], dims), { values: [0.04, 0.04], value: 0.04, source: "sidecar", unequal: false });
  assert.deepEqual(pairReadout([sidecar({}), sidecar({ TotalReadoutTime: 0.06 })], dims), { values: [null, 0.06], value: 0.06, source: "sidecar", unequal: false });
  assert.deepEqual(pairReadout([sidecar({ TotalReadoutTime: 0.04 }), sidecar({ TotalReadoutTime: 0.08 })], dims).unequal, true);
  const none = pairReadout([sidecar({}), sidecar({})], dims);
  assert.deepEqual(none, { values: [null, null], value: 0.05, source: "default", unequal: false });
  assert.deepEqual(chosenReadout("0.05", none), { value: 0.05, source: "default" });
  assert.deepEqual(chosenReadout(" 0.0632 ", none), { value: 0.0632, source: "entered" });
  for (const bad of ["", "0", "-1", "abc"]) assert.throws(() => chosenReadout(bad, none), /positive number of seconds/);
  // selectPair no longer refuses a pair for its readout times.
  const missing = { image: { name: "sub-01_dir-PA_epi.nii.gz" }, sidecar: { PhaseEncodingDirection: "j" }, bval: null };
  assert.equal(selectPair([entry("sub-01_dir-AP_dwi.nii.gz", "j-"), missing]).length, 2);
});

test("b = 0 volumes come from the bval, or are all volumes without one", () => {
  assert.deepEqual(b0Frames(null, 3), [0, 1, 2]);
  assert.deepEqual(b0Frames("0 5 1000 50 2000\n", 5), [0, 1, 3]);
  assert.throws(() => b0Frames("0 1000", 3), /2 values for 3 volumes/);
  assert.throws(() => b0Frames("1000 2000", 2), /no volume with b ≤ 50/);
});

test("the mean averages the chosen volumes voxel by voxel", () => {
  const data = Float32Array.from([1, 2, 10, 20, 3, 4]);
  assert.deepEqual(Array.from(meanFrames(data, 2, [0, 2])), [2, 3]);
});

test("voxel sizes are the affine's column lengths", () => {
  const affine = [[0, -2, 0, 10], [2, 0, 0, 0], [0, 0, 2.5, 0]];
  assert.deepEqual(voxelSizes(affine), [2, 2, 2.5]);
});

test("outputs are named from image 1's BIDS stem", () => {
  assert.equal(bidsStem("sub-01_desc-preproc_dir-AP_dwi.nii.gz"), "sub-01_dir-AP");
  assert.deepEqual(outputNames("sub-01_dir-AP_dwi.nii.gz", "sub-01_dir-PA_epi.nii.gz"), {
    field: "sub-01_dir-AP_fieldmap.nii.gz",
    sidecar: "sub-01_dir-AP_fieldmap.json",
    corrected1: "sub-01_dir-AP_desc-pyhyscoQC_b0.nii.gz",
    corrected2: "sub-01_dir-PA_desc-pyhyscoQC_b0.nii.gz",
  });
  assert.equal(outputNames("b0.nii", "b0.nii.gz").corrected2, "b0_rev_desc-pyhyscoQC_b0.nii.gz");
  const meta = fieldSidecar({ image1: "a.nii.gz", image2: "b.nii.gz", phaseEncodingDirection: "j-", totalReadoutTime: 0.04, totalReadoutTimeSource: "sidecar", iterations: 5 });
  assert.equal(meta.Units, "Hz");
  assert.deepEqual(meta.Sources, ["a.nii.gz", "b.nii.gz"]);
  assert.equal(meta.TotalReadoutTimeSource, "sidecar");
  assert.doesNotMatch(meta.Description, /No sidecar gave|entered in the app/);
  const assumed = fieldSidecar({ image1: "a.nii.gz", image2: "b.nii.gz", phaseEncodingDirection: "j-", totalReadoutTime: 0.05, totalReadoutTimeSource: "default", iterations: 5 });
  assert.match(assumed.Description, /No sidecar gave TotalReadoutTime, so the default 0.05 s was used/);
  const entered = fieldSidecar({ image1: "a.nii.gz", image2: "b.nii.gz", phaseEncodingDirection: "j-", totalReadoutTime: 0.07, totalReadoutTimeSource: "entered", iterations: 5 });
  assert.match(entered.Description, /entered in the app/);
});

test("the downloaded sidecar preserves the actual backend, adapter and fallback reason", () => {
  for (const execution of [
    { backend: "cpu" },
    { backend: "webgpu", adapter: "intel xe-2lpg" },
    { backend: "cpu", gpuError: "WebGPU device was lost" },
  ]) {
    const meta = fieldSidecar({ image1: "ap.nii.gz", image2: "pa.nii.gz", phaseEncodingDirection: "j-", totalReadoutTime: 0.05, iterations: 5, execution });
    assert.deepEqual(JSON.parse(JSON.stringify(meta)).Execution, execution);
  }
});

test("the report provenance records the worker's backend, adapter and fallback reason", () => {
  for (const [out, execution] of [
    [{ backend: "cpu", adapter: null, gpuError: null, iterations: 5 }, { backend: "cpu" }],
    [{ backend: "webgpu", adapter: "intel xe-2lpg", gpuError: null, iterations: 5 }, { backend: "webgpu", adapter: "intel xe-2lpg" }],
    [{ backend: "cpu", adapter: null, gpuError: "WebGPU device was lost", iterations: 5 }, { backend: "cpu", gpuError: "WebGPU device was lost" }],
  ]) {
    const provenance = fieldProvenance({ iterations: out.iterations, reference: "ap.nii.gz", phaseEncodingDirection: "j-", totalReadoutTime: 0.05, execution: fieldExecution(out) });
    assert.deepEqual(JSON.parse(JSON.stringify(provenance)).execution, execution);
    assert.equal(provenance.method, "pyhysco-0.0.4-port");
    assert.equal(provenance.iterations, 5);
  }
});

test("explicit image roles preserve image1 as the field reference despite sorting and b-values", () => {
  const first = entry("z.nii.gz", "j-");
  const second = entry("a.nii.gz", "j", {});
  assert.deepEqual(selectPair([first, second], { ordered: true }).map(value => value.image.name), ["z.nii.gz", "a.nii.gz"]);
});

test("describeGridMismatch reports orientation angle and corner distance when matrix sizes match", () => {
  const dims = [96, 96, 60];
  const a1 = [[2, 0, 0, -96], [0, 2, 0, -96], [0, 0, 2, -60], [0, 0, 0, 1]];
  const rad = (0.6 * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  const a2 = [[2, 0, 0, -96], [0, 2 * c, -2 * s, -96], [0, 2 * s, 2 * c, -60], [0, 0, 0, 1]];
  const { maxCornerMm, maxAngleDeg } = affineMismatch(dims, a1, a2);
  assert.ok(Math.abs(maxAngleDeg - 0.6) < 0.05, `angle ${maxAngleDeg}`);
  assert.ok(maxCornerMm > 1.5 && maxCornerMm < 3.0, `corner ${maxCornerMm}`);

  const sameDimsMsg = describeGridMismatch({ dims, affine: a1 }, { dims, affine: a2 });
  assert.match(sameDimsMsg, /share matrix size \(96×96×60\)/);
  assert.match(sameDimsMsg, /0\.6° orientation offset/);
  assert.match(sameDimsMsg, /mm at the grid corners/);
  assert.match(sameDimsMsg, /resample/i);

  const diffDimsMsg = describeGridMismatch({ dims, affine: a1 }, { dims: [64, 64, 40], affine: a1 });
  assert.match(diffDimsMsg, /different dimensions \(96×96×60 and 64×64×40\)/);

  const shifted = a1.map((row, i) => (i === 2 ? [row[0], row[1], row[2], row[3] + 0.03] : row));
  const tinyShiftMsg = describeGridMismatch({ dims, affine: a1 }, { dims, affine: shifted });
  assert.match(tinyShiftMsg, /up to 0\.03 mm at the grid corners/);
});
