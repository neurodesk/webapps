import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("Mask Compare · Compare masks", async () => {
  const { tables, images } = await analyze(
    { reference: nii([1, 0, 0, 3]), candidate: nii([0, 1, 2, 3]) },
    { mode: "labels" }
  );
  assert.deepEqual(tables.metrics.rows[0], [1, 0, 0, 1, 1, 0, 1, 1]);
  assert.equal(tables.metrics.rows[1].at(-1), null);
  assert.equal(tables.metrics.rows[2][1], 1);
  assert.deepEqual([...images.differences.preview.data.slice(0, 4)], [1, 2, 2, 0]);
});
