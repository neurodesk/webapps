import { test } from "node:test";
import assert from "node:assert/strict";
import { measure } from "../src/analyze.js";

test("Photo Follow-up · Compare areas", async () => {
  const data = new Uint8ClampedArray(9 * 9 * 4).fill(255);
  data.fill(0, 4 * 40, 4 * 40 + 3);
  const image = { width: 9, height: 9, data };
  const row = { x: 4, y: 4, radius: 3, px_per_mm: 2 };
  const r = measure(image, row, "dark areas", 125, () => {});
  assert.equal(r.area, 0.25);
  const unscaled = measure(image, { ...row, px_per_mm: "" }, "dark areas", 125, () => {});
  assert.equal(unscaled.count, 1);
  assert.equal(unscaled.area, null);
  assert.throws(() => measure(image, { ...row, px_per_mm: 0 }, "dark areas", 125, () => {}), /scale/);
});
