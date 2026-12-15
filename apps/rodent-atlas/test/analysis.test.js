import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("Rodent Atlas · Register atlas", async () => {
  await assert.rejects(analyze({ image: nii([1, 2]), template: nii([3, 4]), labels: nii([0, 0]) }), /empty/);
  await assert.rejects(
    analyze({ image: nii([1, 2]), template: nii([3, 4]), labels: nii([1, 2, 3]) }),
    /grids differ/
  );
});
