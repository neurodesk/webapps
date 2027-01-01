import { test } from "node:test";
import assert from "node:assert/strict";
import manifest from "../../../models/medsam2.manifest.json" with { type: "json" };
import automation from "../automation.json" with { type: "json" };
import { MODEL, WINDOW_PRESETS } from "../src/config.js";

test("automated window choices are available in the interactive segmentation workflow", () => {
  const { window } = automation.operations.segment.parameters;
  assert.deepEqual(new Set(WINDOW_PRESETS.map((preset) => preset.id)), new Set(window.enum));
});

test("each segmentation stage resolves the weights for its own ONNX graph", () => {
  for (const stage of ["imageEncoder", "maskDecoder", "memoryEncoder", "memoryAttention"]) {
    const filename = `medsam2-${stage.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase())}.onnx`;
    const asset = manifest.assets.find((entry) => entry.filename === filename);
    assert.equal(MODEL[stage].url, new URL(filename, manifest.base_url).href, stage);
    assert.equal(MODEL[stage].bytes, asset.bytes, stage);
    assert.equal(MODEL[stage].sha256, asset.sha256, stage);
  }
});
