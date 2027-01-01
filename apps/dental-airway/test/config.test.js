// DOM-independent unit tests for config, pinned example verification, and parameter validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import fixtures from "../../../test/example-fixtures/dental-airway.json" with { type: "json" };
import { assertDentalPhantom } from "../../../test-utils/dental-phantom.mjs";
import {
  SettingsError,
  isVerifiedPinnedExample,
  parseSeedMmJson,
  readSettings,
} from "../src/config.js";

test("only the matching dental-airway fixture activates phantom defaults", () => {
  const { name, sha256 } = assertDentalPhantom(fixtures[0], isVerifiedPinnedExample);
  assert.equal(isVerifiedPinnedExample(name, sha256.toUpperCase()), true);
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
