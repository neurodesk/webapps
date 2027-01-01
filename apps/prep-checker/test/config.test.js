import test from "node:test";
import assert from "node:assert/strict";
import { readPrepSettings } from "../src/config.js";

test("preparation settings validate path tilt and clearance", () => {
  const cfg = readPrepSettings({ pathTiltXDeg: 5, pathTiltYDeg: -8, minClearanceMm: 1.8 });
  assert.equal(cfg.pathTiltXDeg, 5);
  assert.equal(cfg.pathTiltYDeg, -8);
  assert.equal(cfg.minClearanceMm, 1.8);
  assert.throws(() => readPrepSettings({ pathTiltXDeg: 60 }), /pathTiltXDeg/);
  assert.throws(() => readPrepSettings({ minClearanceMm: 0.1 }), /minClearanceMm/);
});
