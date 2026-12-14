import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("Tooth Segmentation · Separate teeth", async () => {
  const image = nii([2, 0, 0, 2, 0, 0, 2, 0, 0, 2]);
  const { tables } = await analyze(
    { image },
    { arch: "lower", threshold: 1, minimum: 0.1, separation: 2, midline: 4.5 }
  );
  assert.deepEqual(
    tables.metrics.rows.map((r) => r[1]),
    [41, 42, 31, 32]
  );
});
