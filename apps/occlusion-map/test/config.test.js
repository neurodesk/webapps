import test from "node:test";
import assert from "node:assert/strict";
import { APP, readOcclusionSettings } from "../src/config.js";

test("APP config and occlusion settings validator reject out-of-range thresholds", () => {
  assert.equal(APP.id, "occlusion-map");
  const cfg = readOcclusionSettings({ targetArch: "upper", contactThresholdMm: 0.2, nearThresholdMm: 0.6 });
  assert.equal(cfg.targetArch, "upper");
  assert.equal(cfg.contactThresholdMm, 0.2);
  assert.throws(() => readOcclusionSettings({ contactThresholdMm: 0 }), /contactThresholdMm/);
  assert.throws(() => readOcclusionSettings({ contactThresholdMm: 0.6, nearThresholdMm: 0.3 }), /nearThresholdMm/);
});
