import test from "node:test";
import assert from "node:assert/strict";
import { readSuperimposeSettings } from "../src/config.js";

test("ICP settings validate trimming and wear thresholds", () => {
  const cfg = readSuperimposeSettings({ trimFraction: 0.7, wearThresholdMm: 0.1 });
  assert.equal(cfg.trimFraction, 0.7);
  assert.equal(cfg.wearThresholdMm, 0.1);
  assert.throws(() => readSuperimposeSettings({ trimFraction: 0.1 }), /trimFraction/);
  assert.throws(() => readSuperimposeSettings({ wearThresholdMm: 5 }), /wearThresholdMm/);
});
