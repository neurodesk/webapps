import { test } from "node:test";
import assert from "node:assert/strict";
import { paintColorRamp, paintPolarWheel } from "../src/legend.js";
import { activeSchemeForKind, defaultColourState } from "../src/colour-schemes.js";

function pixelAt(img, x, y) {
  const off = (y * img.width + x) * 4;
  return [img.data[off], img.data[off + 1], img.data[off + 2], img.data[off + 3]];
}

test("paintPolarWheel mirrors left vs right hemispheres horizontally and leaves corners transparent", () => {
  const lut = activeSchemeForKind(defaultColourState(), "polar").rgba;
  const size = 41;
  const lh = paintPolarWheel(lut, size, { side: "lh" });
  const rh = paintPolarWheel(lut, size, { side: "rh" });
  assert.equal(lh.width, size);
  assert.equal(lh.height, size);

  // Corner outside disk is transparent.
  assert.equal(pixelAt(lh, 0, 0)[3], 0);
  // Center is transparent (inner ring).
  assert.equal(pixelAt(lh, 20, 20)[3], 0);

  // Mid-ring pixel at right horizontal meridian (3 o'clock) on LH matches left horizontal meridian (9 o'clock) on RH!
  const midR = 14;
  const lhRight = pixelAt(lh, 20 + midR, 20);
  const rhLeft = pixelAt(rh, 20 - midR, 20);
  assert.equal(lhRight[3], 255);
  assert.deepEqual(lhRight, rhLeft);

  // Upper vertical meridian (12 o'clock) matches on both LH and RH.
  assert.deepEqual(pixelAt(lh, 20, 20 - midR), pixelAt(rh, 20, 20 - midR));
  // Lower vertical meridian (6 o'clock) matches on both LH and RH.
  assert.deepEqual(pixelAt(lh, 20, 20 + midR), pixelAt(rh, 20, 20 + midR));
});

test("paintColorRamp renders LUT endpoints across the bar", () => {
  const lut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    lut[i * 4] = i;
    lut[i * 4 + 1] = 255 - i;
    lut[i * 4 + 2] = 42;
    lut[i * 4 + 3] = 255;
  }
  const ramp = paintColorRamp(lut, 128, 6);
  assert.equal(ramp.width, 128);
  assert.equal(ramp.height, 6);
  assert.deepEqual(pixelAt(ramp, 0, 0), [0, 255, 42, 255]);
  assert.deepEqual(pixelAt(ramp, 127, 5), [255, 0, 42, 255]);
});
