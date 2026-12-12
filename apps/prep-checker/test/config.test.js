import test from "node:test";
import assert from "node:assert/strict";
import { APP, readPrepSettings } from "../src/config.js";

test("APP config and prep settings validator enforce bounds", () => {
  assert.equal(APP.id, "prep-checker");
  const cfg = readPrepSettings({ pathTiltXDeg: 5, minClearanceMm: 1.5 });
  assert.equal(cfg.pathTiltXDeg, 5);
  assert.throws(() => readPrepSettings({ pathTiltXDeg: 60 }), /pathTiltXDeg/);
  assert.throws(() => readPrepSettings({ minClearanceMm: 0.1 }), /minClearanceMm/);
});
