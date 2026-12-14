import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("Radiomics · Extract features", async () => {
  const { tables } = await analyze({ image: nii([1, 8, 1, 8]), labels: nii([1, 1, 1, 1]) }, { bins: 2 });
  assert.deepEqual(tables.metrics.rows[0].slice(-5), [3, 1, 0.5, 0.5, 1]);
});
