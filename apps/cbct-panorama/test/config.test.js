// DOM-independent unit tests for CBCT Panorama configuration and settings validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  PHANTOM_FILENAME,
  PHANTOM_SHA256,
  SettingsError,
  parseArchPointsJson,
  readSettings,
} from "../src/config.js";

test("app id is lowercase kebab-case and config is frozen", () => {
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.equal(APP.id, "cbct-panorama");
  assert.ok(Object.isFrozen(APP));
  assert.equal(PHANTOM_FILENAME, "synthetic-cbct-mandible.nii.gz");
  assert.match(PHANTOM_SHA256, /^[a-f0-9]{64}$/);
});

test("readSettings applies defaults and validates bounds", () => {
  const defaults = readSettings({});
  assert.equal(defaults.slabThicknessMm, 8);
  assert.equal(defaults.slabMode, "raysum");
  assert.equal(defaults.crossSectionSpacingMm, 4);
  assert.equal(defaults.crossSectionWidthMm, 24);
  assert.equal(defaults.crossSectionHeightMm, 28);
  assert.equal(defaults.archPointsMm, null);

  const custom = readSettings({
    slabThicknessMm: 12,
    slabMode: "mip",
    crossSectionSpacingMm: 2.5,
    crossSectionWidthMm: 20,
    crossSectionHeightMm: 30,
    archPointsJson: JSON.stringify([
      [20, 0, 5],
      [0, 20, 5],
      [-20, 0, 5],
    ]),
  });
  assert.equal(custom.slabThicknessMm, 12);
  assert.equal(custom.slabMode, "mip");
  assert.equal(custom.crossSectionSpacingMm, 2.5);
  assert.equal(custom.archPointsMm.length, 3);
});

test("readSettings rejects out-of-range and malformed inputs with SettingsError", () => {
  assert.throws(() => readSettings({ slabThicknessMm: 0.5 }), SettingsError);
  assert.throws(() => readSettings({ slabThicknessMm: 25 }), SettingsError);
  assert.throws(() => readSettings({ slabMode: "minip" }), SettingsError);
  assert.throws(() => readSettings({ crossSectionSpacingMm: 0.5 }), SettingsError);
  assert.throws(() => readSettings({ crossSectionSpacingMm: 12 }), SettingsError);
  assert.throws(() => parseArchPointsJson("not-json"), SettingsError);
  assert.throws(() => parseArchPointsJson("[[0,0,0]]"), SettingsError);
  assert.throws(() => parseArchPointsJson("[[0,0],[1,1]]"), SettingsError);
  assert.throws(() => parseArchPointsJson("[[0,0,0],[10000,0,0]]"), SettingsError);
  assert.throws(() => parseArchPointsJson("[[-501,0,0],[0,0,0]]"), SettingsError);
  assert.throws(() => parseArchPointsJson("[[-300,0,0],[300,0,0]]"), SettingsError);
  assert.throws(() => parseArchPointsJson("[[5,5,5],[5,5,5]]"), SettingsError);
});
