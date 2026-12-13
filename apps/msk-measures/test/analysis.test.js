import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("MSK Measures · Measure tissues", async () => {
  const inputs = { image: nii([1, 1, 2, 3, 4]), labels: nii([1, 1, 2, 3, 4]) };
  const { tables } = await analyze(inputs, { left: 1, right: 2, fat: 3, cartilage: 4 });
  assert.deepEqual(tables.summary.rows[0], [0.003, 200 / 3, 20]);
  assert.deepEqual(tables.metrics.rows[3], ["cartilage", 4, 0.001, 1, 6, 4, 0]);
  await assert.rejects(analyze(inputs, { left: 1, right: 1, fat: 2 }), /distinct/);
});

test("Cartilage morphometry and bilateral muscle analysis work independently", async () => {
  const inputs = { image: nii([8, 9, 10, 11]), labels: nii([1, 1, 2, 2]) };
  const cartilage = await analyze(inputs, { left: 0, right: 0, fat: 0, cartilage: 1 });
  assert.deepEqual(cartilage.tables.metrics.rows[0], ["cartilage", 1, 0.002, 2, 10, 8.5, 0.5]);
  assert.deepEqual(cartilage.tables.summary.rows[0], [null, null, null]);
  const muscles = await analyze(inputs, { right: 2, left: 1 });
  assert.deepEqual(muscles.tables.summary.rows[0], [0.004, 0, null]);
  await assert.rejects(analyze(inputs, { left: 0, right: 0 }), /at least one/);
});
