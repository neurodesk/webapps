import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("PET SUVR · Calculate SUVR", async () => {
  const { images } = await analyze({ image: nii([1, 3, 4]), labels: nii([1, 1, 2]) }, { reference: 1 });
  assert.deepEqual([...images.suvr.preview.data.slice(0, 3)], [0.5, 1.5, 2]);
  await assert.rejects(analyze({ image: nii([0, 2]), labels: nii([1, 2]) }, { reference: 1 }), /positive/);
});
