// DOM-independent unit tests for Dental Age configuration, validation, and strict phantom guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  PHANTOM_SPEC,
  SettingsError,
  TOOTH_FDIS,
  defaultTeethForSize,
  isVerifiedPediatricPhantom,
  mergeTeethOverrides,
  readSettings,
} from "../src/config.js";

test("app id is lowercase kebab-case and config is frozen", () => {
  assert.equal(APP.id, "dental-age");
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.ok(Object.isFrozen(APP));
  assert.deepEqual(TOOTH_FDIS, ["31", "32", "33", "34", "35", "36", "37"]);
});

test("strict phantom guard requires BOTH exact filename AND exact SHA-256", () => {
  assert.equal(
    isVerifiedPediatricPhantom(PHANTOM_SPEC.filename, PHANTOM_SPEC.sha256),
    true,
  );
  // Case-insensitive filename & path stripping allowed only when hash also matches
  assert.equal(
    isVerifiedPediatricPhantom("Synthetic-Pediatric-OPG.PNG", PHANTOM_SPEC.sha256.toUpperCase()),
    true,
  );
  // Wrong filename with exact SHA-256 -> MUST NOT auto-apply
  assert.equal(
    isVerifiedPediatricPhantom("renamed-opg.png", PHANTOM_SPEC.sha256),
    false,
  );
  // Exact filename with wrong SHA-256 -> MUST NOT auto-apply
  assert.equal(
    isVerifiedPediatricPhantom(PHANTOM_SPEC.filename, "0".repeat(64)),
    false,
  );
  // Empty / non-string inputs -> false
  assert.equal(isVerifiedPediatricPhantom("", PHANTOM_SPEC.sha256), false);
  assert.equal(isVerifiedPediatricPhantom(PHANTOM_SPEC.filename, ""), false);
  assert.equal(isVerifiedPediatricPhantom(null, undefined), false);
});

test("readSettings validates sex, chronological age, and third molar parameters", () => {
  assert.deepEqual(readSettings({}), {
    sex: "male",
    chronologicalAgeYears: null,
    thirdMolarStage: "none",
    thirdMolarJaw: "mandible",
    teethJson: "",
  });

  assert.deepEqual(
    readSettings({
      sex: "female",
      chronologicalAgeYears: "10.25",
      thirdMolarStage: "F",
      thirdMolarJaw: "maxilla",
    }),
    {
      sex: "female",
      chronologicalAgeYears: 10.25,
      thirdMolarStage: "F",
      thirdMolarJaw: "maxilla",
      teethJson: "",
    },
  );

  assert.throws(() => readSettings({ sex: "other" }), SettingsError);
  assert.throws(() => readSettings({ chronologicalAgeYears: -1 }), SettingsError);
  assert.throws(() => readSettings({ chronologicalAgeYears: 45 }), SettingsError);
  assert.throws(() => readSettings({ thirdMolarStage: "A" }), SettingsError);
  assert.throws(() => readSettings({ thirdMolarJaw: "palate" }), SettingsError);
});

test("mergeTeethOverrides updates stages and caliper lengths cleanly", () => {
  const base = defaultTeethForSize(840, 420);
  const merged = mergeTeethOverrides(
    base,
    JSON.stringify({
      "35": { stage: "G", lengthPx: 80, openApexPx: 12, closed: false },
      "37": { stage: "H", closed: true },
    }),
  );
  assert.equal(merged["35"].stage, "G");
  assert.equal(merged["35"].lengthPx, 80);
  assert.equal(merged["35"].openApexPx, 12);
  assert.equal(merged["35"].closed, false);
  assert.equal(merged["37"].stage, "H");
  assert.equal(merged["37"].closed, true);
  assert.equal(merged["37"].openApexPx, 0);

  assert.throws(() => mergeTeethOverrides(base, "not json"), SettingsError);
  assert.throws(() => mergeTeethOverrides(base, { "11": { stage: "H" } }), SettingsError);
  assert.throws(() => mergeTeethOverrides(base, { "31": { stage: "Z" } }), SettingsError);
});
