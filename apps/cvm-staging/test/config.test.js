// DOM-independent configuration and strict phantom guard unit tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { regressionFixtures } from "../../../test-utils/example-fixtures.mjs";
import {
  APP,
  LANDMARK_IDS,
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

test("app config is frozen and defines 13 C2–C4 landmarks", () => {
  assert.ok(Object.isFrozen(APP));
  assert.equal(APP.id, "cvm-staging");
  assert.equal(LANDMARK_IDS.length, 13);
  assert.deepEqual(LANDMARK_IDS, [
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
});

test("strict phantom guard requires BOTH exact filename and exact SHA-256", () => {
  assert.equal(
    matchesPinnedExample(PINNED_EXAMPLE.filename, PINNED_EXAMPLE.sha256),
    true,
  );
  assert.equal(
    matchesPinnedExample("SYNTHETIC-CVM-CEPH.PNG", PINNED_EXAMPLE.sha256.toUpperCase()),
    true,
  );
  // Same SHA-256 but different filename -> must NOT auto-apply
  assert.equal(
    matchesPinnedExample("patient-ceph.png", PINNED_EXAMPLE.sha256),
    false,
  );
  // Same filename but different SHA-256 -> must NOT auto-apply
  assert.equal(
    matchesPinnedExample(PINNED_EXAMPLE.filename, "0".repeat(64)),
    false,
  );
  assert.equal(matchesPinnedExample("", PINNED_EXAMPLE.sha256), false);
  assert.equal(matchesPinnedExample(PINNED_EXAMPLE.filename, ""), false);
});

test("the public menu opens with Aariz and excludes the CVM regression phantom", () => {
  assert.equal(examples[0].id, "aariz-clinical-cvm-cs5");
  assert.equal(examples[0].files[0].name, "aariz-clinical-lateral-ceph.png");
  for (const file of examples.flatMap(example => example.files)) {
    assert.notEqual(file.sha256, PINNED_EXAMPLE.sha256);
  }
});

test("the test-only CVM fixture matches the pinned phantom metadata", () => {
  const [phantom] = regressionFixtures(APP.id);
  const [file] = phantom.files;
  assert.equal(file.name, PINNED_EXAMPLE.filename);
  assert.equal(file.sha256, PINNED_EXAMPLE.sha256);
  assert.equal(file.bytes, PINNED_EXAMPLE.bytes);
});

test("automation omits defaults on optional calibration overrides", () => {
  const params = automation.operations.analyze.parameters;
  assert.equal("default" in params.pixelsPerMm, false);
  assert.equal("default" in params.knownMm, false);
  assert.equal("default" in params.rulerP1, false);
  assert.equal("default" in params.rulerP2, false);
  assert.equal("default" in params.landmarksJson, false);
});

test("defaultLandmarksForSize stays strictly within image bounds", () => {
  const lm = defaultLandmarksForSize(640, 480);
  assert.equal(Object.keys(lm).length, 13);
  for (const pt of Object.values(lm)) {
    assert.ok(pt.x >= 0 && pt.x < 640);
    assert.ok(pt.y >= 0 && pt.y < 480);
  }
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
