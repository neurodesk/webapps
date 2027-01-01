// DOM-independent unit tests for Ceph Superimpose config & settings validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { regressionFixtures } from "../../../test-utils/example-fixtures.mjs";
import automation from "../automation.json" with { type: "json" };
import {
  APP,
  defaultLandmarksForSize,
  LANDMARK_IDS,
  PHANTOM_GUARDS,
  readSettings,
  SettingsError,
} from "../src/config.js";

test("the calibration presets match the baseline and follow-up scans in the regression pair", () => {
  const [pair] = regressionFixtures(APP.id);
  for (const [role, guard] of [["baseline", PHANTOM_GUARDS.t1], ["followup", PHANTOM_GUARDS.t2]]) {
    const file = pair.files.find((item) => item.role === role);
    assert.equal(guard.name, file.name);
    assert.equal(guard.sha256, file.sha256);
  }
});

test("readSettings validates methods, scales, and landmark JSON overrides", () => {
  for (const method of automation.operations.superimpose.parameters.method.enum) {
    assert.equal(readSettings({ method }).method, method);
  }
  const defaults = readSettings({});
  assert.equal(defaults.method, "cranial-base-kabsch");
  assert.equal(defaults.pxPerMmT1, 0);
  assert.equal(defaults.pxPerMmT2, 0);

  const custom = readSettings({
    method: "sn-at-sella",
    pxPerMmT1: "3.0",
    pxPerMmT2: 4.5,
    landmarksT1Json: JSON.stringify({ S: { x: 210, y: 180 }, N: [420, 174] }),
  });
  assert.equal(custom.pxPerMmT1, 3);
  assert.equal(custom.pxPerMmT2, 4.5);
  assert.deepEqual(custom.landmarksT1Overrides, {
    S: { x: 210, y: 180 },
    N: { x: 420, y: 174 },
  });

  assert.throws(() => readSettings({ method: "affine" }), SettingsError);
  assert.throws(() => readSettings({ pxPerMmT1: -1 }), SettingsError);
  assert.throws(() => readSettings({ pxPerMmT2: 5000 }), SettingsError);
  assert.throws(() => readSettings({ landmarksT1Json: "{bad" }), SettingsError);
  assert.throws(
    () => readSettings({ landmarksT2Json: JSON.stringify({ UNKNOWN: { x: 1, y: 2 } }) }),
    SettingsError,
  );
});

test("defaultLandmarksForSize generates all 19 finite points inside bounds", () => {
  const lm = defaultLandmarksForSize(640, 600);
  assert.equal(Object.keys(lm).length, 19);
  for (const id of LANDMARK_IDS) {
    assert.ok(lm[id].x > 0 && lm[id].x < 640);
    assert.ok(lm[id].y > 0 && lm[id].y < 600);
  }
});
