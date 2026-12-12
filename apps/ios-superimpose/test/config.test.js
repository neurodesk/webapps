import test from "node:test";
import assert from "node:assert/strict";
import { APP, readSuperimposeSettings } from "../src/config.js";

test("APP config and ICP settings validator enforce bounds", () => {
  assert.equal(APP.id, "ios-superimpose");
  const cfg = readSuperimposeSettings({ trimFraction: 0.7, wearThresholdMm: 0.1 });
  assert.equal(cfg.trimFraction, 0.7);
  assert.throws(() => readSuperimposeSettings({ trimFraction: 0.1 }), /trimFraction/);
  assert.throws(() => readSuperimposeSettings({ wearThresholdMm: 5 }), /wearThresholdMm/);
});
