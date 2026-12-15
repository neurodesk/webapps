import test from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  PHANTOM_FILENAME,
  PHANTOM_SHA256,
  SettingsError,
  isVerifiedSkullPhantom,
  readSettings,
} from "../src/config.js";

test("APP metadata matches cbct-ceph package and automation contract", () => {
  assert.equal(APP.id, "cbct-ceph");
  assert.equal(APP.title, "CBCT-to-Ceph");
  assert.match(APP.version, /^\d+\.\d+\.\d{8}$/);
  assert.match(APP.disclaimer, /not a medical device/i);
});

test("strict phantom guard requires BOTH exact filename and SHA-256 digest", () => {
  assert.equal(isVerifiedSkullPhantom(PHANTOM_FILENAME, PHANTOM_SHA256), true);
  assert.equal(isVerifiedSkullPhantom("SYNTHETIC-CBCT-SKULL.NII.GZ", PHANTOM_SHA256.toUpperCase()), true);
  // Wrong filename with right sha256 -> false
  assert.equal(isVerifiedSkullPhantom("patient-skull.nii.gz", PHANTOM_SHA256), false);
  // Right filename with wrong sha256 -> false
  assert.equal(
    isVerifiedSkullPhantom(
      PHANTOM_FILENAME,
      "0000000000000000000000000000000000000000000000000000000000000000",
    ),
    false,
  );
  assert.equal(isVerifiedSkullPhantom("", ""), false);
});

test("readSettings returns scientific defaults and validates bounds", () => {
  const defaults = readSettings({});
  assert.equal(defaults.view, "lateral-right");
  assert.equal(defaults.geometry, "perspective");
  assert.equal(defaults.mode, "ray-sum");
  assert.equal(defaults.sourceToMidplaneMm, 1524);
  assert.equal(defaults.midplaneToDetectorMm, 152);
  assert.equal(defaults.yawDeg, 0);
  assert.equal(defaults.pitchDeg, 0);
  assert.equal(defaults.rollDeg, 0);
  assert.equal(defaults.detectorMmPerPx, 0.8);
  assert.equal(defaults.gamma, 1.0);
  assert.equal(defaults.invertPolarity, false);
  assert.equal(defaults.slabOverlapMm, 4);

  assert.throws(() => readSettings({ view: "oblique" }), SettingsError);
  assert.throws(() => readSettings({ geometry: "curved" }), SettingsError);
  assert.throws(() => readSettings({ mode: "sum-sq" }), SettingsError);
  assert.throws(() => readSettings({ yawDeg: 46 }), SettingsError);
  assert.throws(() => readSettings({ pitchDeg: -50 }), SettingsError);
  assert.throws(() => readSettings({ rollDeg: 90 }), SettingsError);
  assert.throws(() => readSettings({ detectorMmPerPx: 0.1 }), SettingsError);
  assert.throws(() => readSettings({ detectorMmPerPx: 2.5 }), SettingsError);
  assert.throws(() => readSettings({ gamma: 0.2 }), SettingsError);
  assert.throws(() => readSettings({ gamma: 3.5 }), SettingsError);
  assert.throws(() => readSettings({ slabOverlapMm: -1 }), SettingsError);
  assert.throws(() => readSettings({ slabOverlapMm: 35 }), SettingsError);
  assert.throws(() => readSettings({ sourceToMidplaneMm: 200 }), SettingsError);
  assert.throws(() => readSettings({ midplaneToDetectorMm: 1500 }), SettingsError);
  assert.throws(() => readSettings({ frankfortLandmarksJson: "{bad json" }), SettingsError);
});
