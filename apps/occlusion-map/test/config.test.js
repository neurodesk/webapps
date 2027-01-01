import test from "node:test";
import assert from "node:assert/strict";
import { readOcclusionSettings } from "../src/config.js";

test("contact and near-contact distances stay distinct and ordered on the selected arch", () => {
  const cfg = readOcclusionSettings({ targetArch: "upper", contactThresholdMm: 0.2, nearThresholdMm: 0.6 });
  assert.equal(cfg.targetArch, "upper");
  assert.equal(cfg.contactThresholdMm, 0.2);
  assert.equal(cfg.nearThresholdMm, 0.6);
  assert.throws(() => readOcclusionSettings({ contactThresholdMm: 0 }), /contactThresholdMm/);
  assert.throws(() => readOcclusionSettings({ contactThresholdMm: 0.6, nearThresholdMm: 0.3 }), /nearThresholdMm/);
});
