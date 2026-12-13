import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("ROI Statistics · Measure regions", async () => {
  const { tables } = await analyze({ image: nii([2, 4, 11, 15]), labels: nii([1, 1, 2, 0]) }, { bins: 2 });
  assert.deepEqual(tables.metrics.rows[0], [1, 2, 2, 3, 1, 2, 2.5, 3, 3.5, 4]);
  assert.deepEqual(
    tables.histogram.rows.map((r) => r[4]),
    [1, 1, 1]
  );
});
