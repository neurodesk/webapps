import test from "node:test";
import assert from "node:assert/strict";
import fixtures from "../../../test/example-fixtures/cbct-ceph.json" with { type: "json" };
import { assertDentalPhantom } from "../../../test-utils/dental-phantom.mjs";
import {
  SettingsError,
  isVerifiedSkullPhantom,
  readSettings,
} from "../src/config.js";

test("only the matching cbct-ceph fixture activates phantom defaults", () => {
  const { name, sha256 } = assertDentalPhantom(fixtures[0], isVerifiedSkullPhantom);
  assert.equal(isVerifiedSkullPhantom(name.toUpperCase(), sha256.toUpperCase()), true);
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
