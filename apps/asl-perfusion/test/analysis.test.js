import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("ASL Perfusion · Map perfusion", async () => {
  const { images } = await analyze(
    { control: nii([2, 1, 1]), label: nii([1, 2, 1]), m0: nii([100, 100, 0]) },
    { delay: 0, duration: 1000, bloodT1: 1000, partition: 1, efficiency: 1, floor: 0 }
  );
  assert.deepEqual([...images.valid.preview.data.slice(0, 3)], [1, 1, 0]);
  assert.ok(Math.abs(images.cbf.preview.data[0] - 30 / (1 - Math.exp(-1))) < 0.0001);
  assert.equal(images.cbf.preview.data[1], -images.cbf.preview.data[0]);
});

test("ASL Perfusion excludes NaN M0 background voxels cleanly", async () => {
  const { images, note } = await analyze(
    {
      control: nii([2, 1, Number.NaN]),
      label: nii([1, 2, Number.NaN]),
      m0: nii([100, 100, Number.NaN]),
    },
    { delay: 0, duration: 1000, bloodT1: 1000, partition: 1, efficiency: 1, floor: 0 }
  );
  assert.deepEqual([...images.valid.preview.data.slice(0, 3)], [1, 1, 0]);
  assert.equal(images.cbf.preview.data[2], 0);
  assert.match(note, /Excluded 1 NaN voxel\./);
});
