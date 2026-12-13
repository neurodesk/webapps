import { test } from "node:test";
import assert from "node:assert/strict";
import { removeTrend } from "../src/analyze.js";

test("Connectome Studio · Compute correlations", async () => {
  const x = [4, 7, 10, 13];
  removeTrend(x);
  assert.deepEqual(x, [0, 0, 0, 0]);
});
