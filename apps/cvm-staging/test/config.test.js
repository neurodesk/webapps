// DOM-independent configuration and strict phantom guard unit tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import fixtures from "../../../test/example-fixtures/cvm-staging.json" with { type: "json" };
import { assertDentalPhantom } from "../../../test-utils/dental-phantom.mjs";
import { readFileSync } from "node:fs";
import {
  PINNED_EXAMPLE,
  SettingsError,
  defaultLandmarksForSize,
  matchesPinnedExample,
  parseLandmarkOverrides,
  readSettings,
} from "../src/config.js";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);
const examples = JSON.parse(
  readFileSync(new URL("../examples.json", import.meta.url), "utf8"),
);

test("the C2–C4 template places all landmarks inside the image and round-trips as overrides", () => {
  const lm = defaultLandmarksForSize(640, 480);
  assert.deepEqual(Object.keys(lm), [
    "C2p",
    "C2m",
    "C2a",
    "C3up",
    "C3ua",
    "C3lp",
    "C3m",
    "C3la",
    "C4up",
    "C4ua",
    "C4lp",
    "C4m",
    "C4la",
  ]);
  assert.deepEqual(readSettings({ landmarksJson: JSON.stringify(lm) }).landmarkOverrides, lm);
  for (const pt of Object.values(lm)) {
    assert.ok(pt.x >= 0 && pt.x < 640);
    assert.ok(pt.y >= 0 && pt.y < 480);
  }
});

test("only the matching cvm-staging fixture activates phantom defaults", () => {
  const { name, sha256, bytes } = assertDentalPhantom(fixtures[0], matchesPinnedExample);
  assert.equal(matchesPinnedExample(" " + name.toUpperCase() + " ", sha256.toUpperCase()), true);
  assert.equal(bytes, PINNED_EXAMPLE.bytes);
});

test("the public menu opens with Aariz and excludes the CVM regression phantom", () => {
  assert.equal(examples[0].id, "aariz-clinical-cvm-cs5");
  assert.equal(examples[0].files[0].name, "aariz-clinical-lateral-ceph.png");
  for (const file of examples.flatMap(example => example.files)) {
    assert.notEqual(file.sha256, PINNED_EXAMPLE.sha256);
  }
});

test("automation omits defaults on optional calibration overrides", () => {
  const params = automation.operations.analyze.parameters;
  assert.equal("default" in params.pixelsPerMm, false);
  assert.equal("default" in params.knownMm, false);
  assert.equal("default" in params.rulerP1, false);
  assert.equal("default" in params.rulerP2, false);
  assert.equal("default" in params.landmarksJson, false);
});

test("readSettings validates sex, clinicianStage, thresholds, ruler, and landmark overrides", () => {
  const defaults = readSettings({});
  assert.equal(defaults.patientSex, "unspecified");
  assert.equal(defaults.clinicianStage, "auto");
  assert.equal(defaults.concavityThresholdMm, 1.0);
  assert.equal(defaults.concavityThresholdPct, 8.0);
  assert.equal(defaults.pixelsPerMm, 0);

  assert.throws(() => readSettings({ patientSex: "other" }), SettingsError);
  assert.throws(() => readSettings({ clinicianStage: "CS7" }), SettingsError);
  assert.throws(() => readSettings({ concavityThresholdMm: 0 }), SettingsError);
  assert.throws(() => readSettings({ concavityThresholdPct: 50 }), SettingsError);
  assert.throws(() => readSettings({ pixelsPerMm: -1 }), SettingsError);
  assert.throws(
    () => readSettings({ rulerP1: [10, 10], rulerP2: [110, 10], knownMm: 0 }),
    SettingsError,
  );
  assert.throws(() => readSettings({ rulerP1: [10, 10] }), SettingsError);

  const parsed = parseLandmarkOverrides('{"C2m":[200,150],"ignored":[0,0]}');
  assert.deepEqual(parsed, { C2m: { x: 200, y: 150 } });
  assert.throws(() => parseLandmarkOverrides("{bad json"), SettingsError);
});
