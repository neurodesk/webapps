import { test } from "node:test";
import assert from "node:assert/strict";
import { buildColorMapPixels, buildOverlayPixels } from "../src/display.js";

test("buildOverlayPixels and buildColorMapPixels respect opacity === 0 cleanly", () => {
  const mask = new Uint8Array(16).fill(1);
  const boundary = new Uint8Array(16).fill(1);
  const colorMap = new Uint8Array(16).fill(3);

  const overlayZero = buildOverlayPixels(mask, boundary, 4, 4, 0);
  const colorsZero = buildColorMapPixels(colorMap, 4, 4, 0);
  for (let i = 0; i < 16; i++) {
    assert.equal(overlayZero[i * 4 + 3], 0, "overlay alpha must be 0 when opacity === 0");
    assert.equal(colorsZero[i * 4 + 3], 0, "color map alpha must be 0 when opacity === 0");
  }
});
