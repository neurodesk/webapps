// DOM-independent config and parameter validation unit tests (Node, no browser).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  DEFAULTS,
  LANDMARK_DEFS,
  SCHNEIDER_BANDS,
  SCHNEIDER_BAND_EXTENSION_NOTE,
  SettingsError,
  defaultLandmarksForImage,
  readSettings,
} from "../src/config.js";

test("app config is frozen with lowercase kebab-case id and disclaimer", () => {
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.ok(Object.isFrozen(APP));
  assert.equal(
    APP.disclaimer,
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  assert.equal(LANDMARK_DEFS.length, 6);
});

test("readSettings returns frozen defaults and parses valid tooth notations", () => {
  const defaults = readSettings({});
  assert.ok(Object.isFrozen(defaults));
  assert.equal(defaults.knownFileLengthMm, DEFAULTS.knownFileLengthMm);
  assert.equal(defaults.pixelsPerMm, 0);
  assert.equal(defaults.notation, "fdi");
  assert.equal(defaults.toothFdi, null);

  const fdi = readSettings({ notation: "fdi", toothId: "46" });
  assert.equal(fdi.toothFdi, 46);
  assert.equal(fdi.toothId, "46");

  const universal = readSettings({ notation: "universal", toothId: "30" });
  assert.equal(universal.toothFdi, 46);
  assert.equal(universal.toothId, "30");

  const palmer = readSettings({ notation: "palmer", toothId: "LR6" });
  assert.equal(palmer.toothFdi, 46);
  assert.equal(palmer.toothId, "LR6");
});

test("readSettings parses valid point overrides and rejects out-of-range inputs", () => {
  const withPts = readSettings({
    knownFileLengthMm: 25,
    pixelsPerMm: 10,
    orifice: [220, 140],
    apex: { x: 260, y: 329 },
  });
  assert.deepEqual(withPts.landmarkOverrides.orifice, { x: 220, y: 140 });
  assert.deepEqual(withPts.landmarkOverrides.apex, { x: 260, y: 329 });

  assert.throws(
    () => readSettings({ knownFileLengthMm: 2 }),
    (err) => err instanceof SettingsError && err.field === "knownFileLengthMm",
  );
  assert.throws(
    () => readSettings({ pixelsPerMm: -1 }),
    (err) => err instanceof SettingsError && err.field === "pixelsPerMm",
  );
  assert.throws(
    () => readSettings({ notation: "unknown" }),
    (err) => err instanceof SettingsError && err.field === "notation",
  );
  assert.throws(
    () => readSettings({ notation: "fdi", toothId: "99" }),
    (err) => err instanceof SettingsError && err.field === "toothId",
  );
  assert.throws(
    () => readSettings({ orifice: [10] }),
    (err) => err instanceof SettingsError && err.field === "orifice",
  );
});

test("defaultLandmarksForImage places four canal landmarks inside image bounds", () => {
  const pts = defaultLandmarksForImage(512, 512);
  for (const id of ["orifice", "curveStart", "midCurve", "apex"]) {
    assert.ok(pts[id].x > 0 && pts[id].x < 512, id);
    assert.ok(pts[id].y > 0 && pts[id].y < 512, id);
  }
  assert.equal(pts.fileStart, null);
  assert.equal(pts.fileEnd, null);
});

test("SCHNEIDER_BANDS and extension note document original Schneider (1971) bands and continuous gap interpolation", () => {
  assert.equal(SCHNEIDER_BANDS.length, 3);
  assert.equal(SCHNEIDER_BANDS[0].originalBand, "≤ 5°");
  assert.equal(SCHNEIDER_BANDS[1].originalBand, "10–20°");
  assert.equal(SCHNEIDER_BANDS[2].originalBand, "25–70°");
  assert.match(SCHNEIDER_BAND_EXTENSION_NOTE, /≤ 5°/);
  assert.match(SCHNEIDER_BAND_EXTENSION_NOTE, /10–20°/);
  assert.match(SCHNEIDER_BAND_EXTENSION_NOTE, /25–70°/);
  assert.match(SCHNEIDER_BAND_EXTENSION_NOTE, /5–10°/);
  assert.match(SCHNEIDER_BAND_EXTENSION_NOTE, /20–25°/);
});
