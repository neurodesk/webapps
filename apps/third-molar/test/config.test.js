// DOM-independent unit tests for Third Molar Risk config & parameter parsing.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  POINT_LANDMARK_IDS,
  ROOD_SHEHAB_IDS,
  SYNTHETIC_EXAMPLE_FILENAME,
  SYNTHETIC_EXAMPLE_SHA256,
  SettingsError,
  isPinnedSyntheticExample,
  readSettings,
} from "../src/config.js";

test("app id is lowercase kebab-case and config is frozen", () => {
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.equal(APP.id, "third-molar");
  assert.ok(Object.isFrozen(APP));
  assert.equal(POINT_LANDMARK_IDS.length, 9);
  assert.equal(ROOD_SHEHAB_IDS.length, 7);
});

test("isPinnedSyntheticExample requires BOTH exact filename and exact SHA-256", () => {
  assert.equal(
    isPinnedSyntheticExample(SYNTHETIC_EXAMPLE_FILENAME, SYNTHETIC_EXAMPLE_SHA256),
    true,
  );
  assert.equal(
    isPinnedSyntheticExample("other-cbct.nii.gz", SYNTHETIC_EXAMPLE_SHA256),
    false,
  );
  assert.equal(
    isPinnedSyntheticExample(SYNTHETIC_EXAMPLE_FILENAME, "0".repeat(64)),
    false,
  );
});

test("readSettings validates toothFdi, canalRadiusMm, roodSignsJson, and landmarksJson", () => {
  const s = readSettings({
    toothFdi: "38",
    canalRadiusMm: 1.8,
    roodSignsJson: JSON.stringify(["darkening_of_root", "interruption_white_line"]),
    landmarksJson: JSON.stringify({ m3ApexMm: [1, 2, 3] }),
  });
  assert.equal(s.toothFdi, "38");
  assert.equal(s.canalRadiusMm, 1.8);
  assert.deepEqual(s.roodSignIds, ["darkening_of_root", "interruption_white_line"]);
  assert.deepEqual(s.landmarkOverrides.m3ApexMm, [1, 2, 3]);

  assert.throws(() => readSettings({ toothFdi: "18" }), SettingsError);
  assert.throws(() => readSettings({ canalRadiusMm: 0.1 }), SettingsError);
  assert.throws(() => readSettings({ roodSignsJson: '["unknown_sign"]' }), SettingsError);
  assert.throws(() => readSettings({ landmarksJson: "{bad json" }), SettingsError);
});
