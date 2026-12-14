import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("Transform Studio · Apply transform", async () => {
  const affine = [new File(["1 0 0 1\n0 1 0 0\n0 0 1 0\n0 0 0 1"], "translation.txt")];
  const inputs = {
    moving: nii([5, 9, 10]),
    fixed: nii([0, 0, 0]),
    affine,
    points: [new File(["id,x,y,z\na,0,2,4"], "points.csv")],
  };
  const { tables, images } = await analyze(inputs, { interpolation: "nearest" });
  assert.deepEqual([...images.resampled.preview.data.slice(0, 3)], [0, 5, 9]);
  assert.deepEqual(tables.landmarks.rows, [["a", 1, 2, 4]]);
  await assert.rejects(
    analyze({ ...inputs, affine: [new File(["1 2 3"], "bad.txt")] }, { interpolation: "linear" }),
    /affine/
  );
});
