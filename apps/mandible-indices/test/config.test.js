// DOM-independent unit tests for Mandible Indices config, landmark definitions,
// Klemetti MCI classes, and parameter validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULTS,
  LANDMARKS,
  LANDMARK_IDS,
  LATERALITY,
  SettingsError,
  defaultLandmarksForSize,
  normalizeLandmarks,
  readSettings,
} from "../src/config.js";

test("defines all 10 bilateral landmarks following radiological laterality convention", () => {
  assert.deepEqual(LANDMARK_IDS, [
    "R_CO",
    "R_GO",
    "R_MF",
    "R_MC_IN",
    "R_MC_OUT",
    "L_CO",
    "L_GO",
    "L_MF",
    "L_MC_IN",
    "L_MC_OUT",
  ]);
  assert.equal(LATERALITY.R.label, "Patient Right (Image Left)");
  assert.equal(LATERALITY.L.label, "Patient Left (Image Right)");

  const defaults = defaultLandmarksForSize(768, 384);
  for (const lm of LANDMARKS) {
    assert.ok(defaults[lm.id], `default point for ${lm.id}`);
    if (lm.side === "R") {
      assert.ok(defaults[lm.id].x < 384, `${lm.id} should be on image left (x < width/2)`);
    } else {
      assert.ok(defaults[lm.id].x > 384, `${lm.id} should be on image right (x > width/2)`);
    }
  }
});

test("readSettings validates defaults and rejects invalid values", () => {
  const s = readSettings();
  assert.deepEqual(s, DEFAULTS);

  const custom = readSettings({
    autoRefineCortex: true,
    pixelsPerMm: "3.0",
    mciRight: "C2",
    mciLeft: "C1",
  });
  assert.equal(custom.autoRefineCortex, true);
  assert.equal(custom.pixelsPerMm, 3);
  assert.equal(custom.mciRight, "C2");
  assert.equal(custom.mciLeft, "C1");
  assert.equal(readSettings({ mciLeft: "C3" }).mciLeft, "C3");

  assert.throws(() => readSettings({ pixelsPerMm: -1 }), SettingsError);
  assert.throws(() => readSettings({ pixelsPerMm: 2000 }), SettingsError);
  assert.throws(() => readSettings({ mciRight: "C4" }), SettingsError);
  assert.throws(() => readSettings({ mciLeft: "invalid" }), SettingsError);
});

test("normalizeLandmarks validates JSON strings, bounds, and finite coordinates", () => {
  const parsed = normalizeLandmarks(
    JSON.stringify({ R_CO: { x: 100, y: 80 }, L_CO: { x: 650, y: 70 } }),
    { width: 768, height: 384 },
  );
  assert.deepEqual(parsed, { R_CO: { x: 100, y: 80 }, L_CO: { x: 650, y: 70 } });

  assert.throws(() => normalizeLandmarks("{bad json"), SettingsError);
  assert.throws(() => normalizeLandmarks({ R_CO: { x: -5, y: 10 } }, { width: 768, height: 384 }), SettingsError);
  assert.throws(() => normalizeLandmarks({ R_CO: { x: 800, y: 10 } }, { width: 768, height: 384 }), SettingsError);
  assert.throws(() => normalizeLandmarks({ R_CO: { x: Number.NaN, y: 10 } }), SettingsError);
});
