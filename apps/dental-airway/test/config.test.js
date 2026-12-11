// DOM-independent unit tests for config, pinned example verification, and parameter validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  PINNED_EXAMPLE_FILENAME,
  PINNED_EXAMPLE_SHA256,
  SettingsError,
  isVerifiedPinnedExample,
  parseSeedMmJson,
  readSettings,
} from "../src/config.js";

test("app id is lowercase kebab-case and config is frozen", () => {
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.ok(Object.isFrozen(APP));
  assert.equal(
    APP.disclaimer,
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
});

test("isVerifiedPinnedExample requires BOTH exact filename and exact SHA-256", () => {
  assert.equal(isVerifiedPinnedExample(PINNED_EXAMPLE_FILENAME, PINNED_EXAMPLE_SHA256), true);
  assert.equal(
    isVerifiedPinnedExample(PINNED_EXAMPLE_FILENAME, PINNED_EXAMPLE_SHA256.toUpperCase()),
    true,
  );
  assert.equal(isVerifiedPinnedExample("other-scan.nii.gz", PINNED_EXAMPLE_SHA256), false);
  assert.equal(isVerifiedPinnedExample(PINNED_EXAMPLE_FILENAME, "0".repeat(64)), false);
  assert.equal(isVerifiedPinnedExample("", ""), false);
});

test("parseSeedMmJson parses array and object forms and rejects invalid inputs", () => {
  assert.deepEqual(parseSeedMmJson("[0, -16, 36]"), [0, -16, 36]);
  assert.deepEqual(parseSeedMmJson('{"x": 22, "y": 12, "z": 44}'), [22, 12, 44]);
  assert.equal(parseSeedMmJson(""), null);
  assert.equal(parseSeedMmJson(null), null);
  assert.throws(() => parseSeedMmJson("not-json"), SettingsError);
  assert.throws(() => parseSeedMmJson("[1, 2]"), SettingsError);
  assert.throws(() => parseSeedMmJson('{"x": 1, "y": "bad", "z": 3}'), SettingsError);
});

test("readSettings validates ranges and Z bounds", () => {
  const defaults = readSettings({});
  assert.equal(defaults.mode, "airway");
  assert.equal(defaults.maxIntensity, -450);
  assert.equal(defaults.graftLiftMm, 8);
  assert.equal(defaults.zMinMm, null);
  assert.equal(defaults.zMaxMm, null);
  assert.equal(defaults.seedMm, null);

  const custom = readSettings({
    mode: "sinus",
    maxIntensity: -500,
    zMinMm: 20,
    zMaxMm: 60,
    graftLiftMm: 10,
    seedMmJson: "[22, 12, 44]",
  });
  assert.equal(custom.mode, "sinus");
  assert.equal(custom.maxIntensity, -500);
  assert.equal(custom.graftLiftMm, 10);
  assert.deepEqual(custom.seedMm, [22, 12, 44]);

  const unsignedCbct = readSettings({
    mode: "airway",
    maxIntensity: 1200,
    seedMmJson: "[0, -16, 36]",
  });
  assert.equal(unsignedCbct.maxIntensity, 1200);

  assert.throws(() => readSettings({ mode: "invalid" }), SettingsError);
  assert.throws(() => readSettings({ maxIntensity: -1550 }), SettingsError);
  assert.throws(() => readSettings({ maxIntensity: 4050 }), SettingsError);
  assert.throws(() => readSettings({ graftLiftMm: -1 }), SettingsError);
  assert.throws(() => readSettings({ graftLiftMm: 20 }), SettingsError);
  assert.throws(() => readSettings({ zMinMm: 50, zMaxMm: 20 }), SettingsError);
});
