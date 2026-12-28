import { test } from "node:test";
import assert from "node:assert/strict";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";
import { assembleJob, defaultThickness, describeStack, formatDims, isMaskName, isNiftiName, matchMasks, partitionInputFiles, stem, volumeDescription } from "../src/stacks.js";

test("names and stems", () => {
  assert.equal(stem("stack-d2.nii.gz"), "stack-d2");
  assert.equal(stem("volume.nii"), "volume");
  assert.equal(isNiftiName("a.NII.GZ"), true);
  assert.equal(isNiftiName("a.dcm"), false);
  assert.equal(formatDims([84, 82, 75]), "84 × 82 × 75");
});

test("thickness defaults to the slice spacing", () => {
  assert.equal(defaultThickness([1, 1, 3.5]), 3.5);
  assert.equal(defaultThickness([1.25, 1.25, 1.2549]), 1.25);
  assert.equal(defaultThickness([1, 1, 0]), 3);
  assert.equal(defaultThickness(undefined), 3);
});

test("describeStack reads dimensions and spacing from gzipped and plain NIfTI", async () => {
  for (const gzip of [true, false]) {
    const file = new File([syntheticNifti({ dims: [5, 6, 7], spacing: [1, 1, 2.5], gzip })], gzip ? "s.nii.gz" : "s.nii");
    const description = await describeStack(file);
    assert.deepEqual(description.dims, [5, 6, 7]);
    assert.equal(description.slices, 7);
    assert.equal(description.thickness, 2.5);
  }
  await assert.rejects(describeStack(new File([new Uint8Array(400)], "x.nii")), /not a NIfTI-1/);
});

test("reopened results convert spatial units to millimetres independently of time units", async () => {
  for (const [units, size] of [[1, 0.0008], [2, 0.8], [3, 800], [0, 0.8]]) {
    const data = syntheticNifti({ spacing: [size, size, size], gzip: false });
    data[123] = units | 8;
    const volume = new File([data], "result.nii");
    assert.equal(await volumeDescription(volume, false), "Reconstructed volume, 0.8 mm isotropic");
  }
});

test("reopened results omit resolution for undefined spatial unit codes", async () => {
  for (const units of [4, 5, 6, 7]) {
    const data = syntheticNifti({ spacing: [0.8, 0.8, 0.8], gzip: false });
    data[123] = units;
    const volume = new File([data], "result.nii");
    assert.equal(await volumeDescription(volume, false), "Reconstructed volume");
  }
});

test("reopened results omit invalid and anisotropic spacing", async () => {
  for (const spacing of [[0, 1, 1], [1, NaN, 1], [1, 1, 0], [-1, -1, -1], [1, 1, 2], [0.8, 0.8000001, 0.8]]) {
    const volume = new File([syntheticNifti({ spacing })], "result.nii.gz");
    assert.equal(await volumeDescription(volume, false), "Reconstructed volume");
  }
});

test("masks pair by name and never silently by file order", () => {
  assert.deepEqual(matchMasks(["a.nii.gz", "b.nii.gz"], ["m1.nii.gz", "m2.nii.gz"]), [-1, -1]);
  assert.deepEqual(matchMasks(["stack-d0.nii.gz", "stack-d1.nii.gz", "stack-d2.nii.gz"], ["stack-d2_mask.nii.gz"]), [2]);
  assert.deepEqual(matchMasks(["stack-1.nii.gz", "stack-10.nii.gz"], ["stack-10-mask.nii.gz"]), [1]);
  assert.deepEqual(matchMasks(["a.nii.gz", "b.nii.gz", "c.nii.gz"], ["other.nii.gz"]), [-1]);
});

test("assembleJob names parts and rejects incomplete masks", () => {
  const stack = new File([new Uint8Array(1)], "a.nii.gz");
  const mask = new File([new Uint8Array(1)], "a_mask.nii.gz");
  const complete = assembleJob([{ file: stack, thickness: 2, mask }], { registration: "stack" });
  assert.deepEqual(Object.keys(complete.files), ["stack-0", "mask-0"]);
  assert.deepEqual(complete.spec.stacks, [{ file: "stack-0", thickness: 2, mask: "mask-0" }]);
  assert.equal(complete.masksUsed, true);
  assert.throws(() => assembleJob([{ file: stack, thickness: 2, mask }, { file: stack, thickness: 2, mask: null }], {}), /Assign a mask to every stack/);
});

test("masked stack names stay stacks while mask filenames classify as masks", () => {
  for (const stackName of [
    "stack1_masked.nii.gz",
    "stack2_masked.nii.gz",
    "maskedStack1.nii.gz",
    "stack1_brainmasked.nii.gz",
    "sub-01_unmasked_T2w.nii.gz",
    "stack1_masked_brain.nii.gz",
    "stack1-masked-n4.nii.gz",
    "stack1_brain.nii.gz",
  ]) {
    assert.equal(isMaskName(stackName), false, `${stackName} must be treated as a stack`);
  }
  for (const maskName of [
    "stack1_mask.nii.gz",
    "stack1-mask.nii.gz",
    "stack1mask.nii.gz",
    "T2mask.nii.gz",
    "stack1_mask (1).nii.gz",
    "mask 1.nii.gz",
    "masks_1.nii.gz",
    "stack1_masks.nii.gz",
    "maskA.nii.gz",
    "stack1BrainMask.nii.gz",
    "stack3_mask3d.nii.gz",
    "sub-01_brainmask.nii.gz",
    "sub-01_desc-brain_mask.nii.gz",
    "mask_01.nii.gz",
    "mask1.nii.gz",
    "stack1_masked_mask.nii.gz",
    "stack1_mask_masked.nii.gz",
  ]) {
    assert.equal(isMaskName(maskName), true, `${maskName} must be treated as a mask`);
  }

  const files = [
    new File([new Uint8Array(1)], "stack1_masked.nii.gz"),
    new File([new Uint8Array(1)], "stack2_masked.nii.gz"),
    new File([new Uint8Array(1)], "stack1mask.nii.gz"),
    new File([new Uint8Array(1)], "T2mask.nii.gz"),
  ];
  const split = partitionInputFiles(files);
  assert.deepEqual(split.stacks.map((f) => f.name), ["stack1_masked.nii.gz", "stack2_masked.nii.gz"]);
  assert.deepEqual(split.maskFiles.map((f) => f.name), ["stack1mask.nii.gz", "T2mask.nii.gz"]);

  const explicitMasks = partitionInputFiles(files, { asMasks: true });
  assert.equal(explicitMasks.stacks.length, 0);
  assert.equal(explicitMasks.maskFiles.length, 4);
});
