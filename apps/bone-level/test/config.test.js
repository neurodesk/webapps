// DOM-independent config and settings validation tests for Bone Level.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  DEFAULTS,
  LANDMARK_SPECS,
  SettingsError,
  buildDefaultLandmarks,
  readSettings,
} from "../src/config.js";

test("app id is lowercase kebab-case and config is frozen", () => {
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.equal(APP.id, "bone-level");
  assert.ok(Object.isFrozen(APP));
  assert.ok(Object.isFrozen(DEFAULTS));
  assert.equal(LANDMARK_SPECS.length, 8);
});

test("readSettings returns defaults and accepts valid dental notations and FDI teeth", () => {
  const def = readSettings({});
  assert.equal(def.toothFdi, 46);
  assert.equal(def.notation, "fdi");
  assert.equal(def.pixelsPerMm, 0);
  assert.equal(def.physiologicAllowanceMm, 0);
  assert.equal(def.patientAgeYears, 0);
  assert.equal(def.landmarksOverride, null);

  const custom = readSettings({
    toothFdi: 16,
    notation: "palmer",
    pixelsPerMm: "10.0",
    physiologicAllowanceMm: "1.5",
    patientAgeYears: "45",
  });
  assert.equal(custom.toothFdi, 16);
  assert.equal(custom.notation, "palmer");
  assert.equal(custom.pixelsPerMm, 10);
  assert.equal(custom.physiologicAllowanceMm, 1.5);
  assert.equal(custom.patientAgeYears, 45);
});

test("readSettings rejects invalid FDI tooth numbers, notations, and out-of-range values", () => {
  assert.throws(
    () => readSettings({ toothFdi: 19 }),
    (err) => err instanceof SettingsError && err.field === "toothFdi",
  );
  assert.throws(
    () => readSettings({ toothFdi: 49 }),
    (err) => err instanceof SettingsError && err.field === "toothFdi",
  );
  assert.throws(
    () => readSettings({ notation: "zsigmondy" }),
    (err) => err instanceof SettingsError && err.field === "notation",
  );
  assert.throws(
    () => readSettings({ pixelsPerMm: -2 }),
    (err) => err instanceof SettingsError && err.field === "pixelsPerMm",
  );
  assert.throws(
    () => readSettings({ physiologicAllowanceMm: 5 }),
    (err) => err instanceof SettingsError && err.field === "physiologicAllowanceMm",
  );
  assert.throws(
    () => readSettings({ patientAgeYears: 150 }),
    (err) => err instanceof SettingsError && err.field === "patientAgeYears",
  );
  assert.throws(
    () => readSettings({ landmarksJson: "{bad json" }),
    (err) => err instanceof SettingsError,
  );
});

test("readSettings parses valid landmarksJson override", () => {
  const parsed = readSettings({
    landmarksJson: JSON.stringify({
      M_CEJ: { x: 100, y: 200 },
      M_CREST: { x: 100, y: 240 },
      M_APEX: { x: 100, y: 340 },
    }),
  });
  assert.deepEqual(parsed.landmarksOverride, {
    M_CEJ: { x: 100, y: 200 },
    M_CREST: { x: 100, y: 240 },
    M_APEX: { x: 100, y: 340 },
  });
});

test("buildDefaultLandmarks places 6 core markers inside image dimensions", () => {
  const pts = buildDefaultLandmarks(512, 512);
  for (const key of ["M_CEJ", "M_CREST", "M_APEX", "D_CEJ", "D_CREST", "D_APEX"]) {
    assert.ok(pts[key].x > 0 && pts[key].x < 512);
    assert.ok(pts[key].y > 0 && pts[key].y < 512);
  }
});
