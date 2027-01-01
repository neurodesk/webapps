// DOM-independent unit tests for Third Molar Risk config & parameter parsing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fixtures from "../../../test/example-fixtures/third-molar.json" with { type: "json" };
import { assertDentalPhantom } from "../../../test-utils/dental-phantom.mjs";
import {
  SettingsError,
  isPinnedSyntheticExample,
  readSettings,
} from "../src/config.js";

test("only the matching third-molar fixture activates phantom defaults", () => {
  assertDentalPhantom(fixtures[0], isPinnedSyntheticExample);
});

test("readSettings validates toothFdi, canalRadiusMm, roodSignsJson, and landmarksJson", () => {
  const s = readSettings({
    toothFdi: "38",
    canalRadiusMm: 1.8,
    roodSignsJson: JSON.stringify(["darkening_of_root", "interruption_white_line", "darkening_of_root"]),
    landmarksJson: JSON.stringify({ m3ApexMm: [1, 2, 3], canalPointsMm: [[1, 5, 2], [3, 4, 0]] }),
  });
  assert.equal(s.toothFdi, "38");
  assert.equal(s.canalRadiusMm, 1.8);
  assert.deepEqual(s.roodSignIds, ["darkening_of_root", "interruption_white_line"]);
  assert.deepEqual(s.landmarkOverrides.m3ApexMm, [1, 2, 3]);
  assert.deepEqual(s.landmarkOverrides.canalPointsMm, [[1, 5, 2], [3, 4, 0]]);

  assert.throws(() => readSettings({ toothFdi: "18" }), SettingsError);
  assert.throws(() => readSettings({ canalRadiusMm: 0.1 }), SettingsError);
  assert.throws(() => readSettings({ roodSignsJson: '["unknown_sign"]' }), SettingsError);
  assert.throws(() => readSettings({ landmarksJson: "{bad json" }), SettingsError);
});
