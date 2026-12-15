// DOM-independent unit tests for Dental Film Ruler config & settings validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  CALIBRATION_MODES,
  DEFAULTS,
  DISCLAIMER,
  REFERENCE_PLANES,
  SettingsError,
  readSettings,
} from "../src/config.js";

test("app config is valid and frozen", () => {
  assert.equal(APP.id, "dental-film-ruler");
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.equal(APP.title, "Dental Film Ruler");
  assert.ok(Object.isFrozen(APP));
  assert.equal(
    DISCLAIMER,
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  assert.deepEqual(CALIBRATION_MODES, ["none", "ruler", "dicom", "manual"]);
  assert.deepEqual(REFERENCE_PLANES, ["object", "detector"]);
});

test("readSettings defaults to uncalibrated none mode and object reference plane", () => {
  const settings = readSettings();
  assert.equal(DEFAULTS.calibrationMode, "none");
  assert.equal(settings.calibrationMode, "none");
  assert.equal(settings.referenceMm, 10.0);
  assert.equal(settings.referencePlane, "object");
  assert.equal(settings.manualPixelsPerMm, 0);
  assert.equal(settings.magnificationFactor, 1.0);
  assert.equal(settings.ref1, null);
  assert.equal(settings.p1, null);
});

test("readSettings parses valid coordinate overrides, referencePlane, and magnification", () => {
  const settings = readSettings({
    calibrationMode: "manual",
    referenceMm: 5.0,
    referencePlane: "detector",
    manualPixelsPerMm: 8.5,
    magnificationFactor: 1.25,
    ref1: [10, 20],
    ref2: { x: 60, y: 20 },
    p1: [100, 100],
    p2: [200, 100],
    p3: [200, 250],
  });
  assert.equal(settings.calibrationMode, "manual");
  assert.equal(settings.referencePlane, "detector");
  assert.equal(settings.manualPixelsPerMm, 8.5);
  assert.equal(settings.magnificationFactor, 1.25);
  assert.deepEqual(settings.ref1, { x: 10, y: 20 });
  assert.deepEqual(settings.ref2, { x: 60, y: 20 });
  assert.deepEqual(settings.p3, { x: 200, y: 250 });
});

test("readSettings rejects invalid calibration mode, referenceMm, referencePlane, manual scale, and magnification < 1.0 or > 2.0", () => {
  assert.throws(
    () => readSettings({ calibrationMode: "bogus" }),
    (err) => err instanceof SettingsError && err.field === "calibrationMode",
  );
  assert.throws(
    () => readSettings({ referenceMm: 0 }),
    (err) => err instanceof SettingsError && err.field === "referenceMm",
  );
  assert.throws(
    () => readSettings({ referenceMm: 600 }),
    (err) => err instanceof SettingsError && err.field === "referenceMm",
  );
  assert.throws(
    () => readSettings({ referencePlane: "midplane" }),
    (err) => err instanceof SettingsError && err.field === "referencePlane",
  );
  assert.throws(
    () => readSettings({ calibrationMode: "manual", manualPixelsPerMm: 0 }),
    (err) => err instanceof SettingsError && err.field === "manualPixelsPerMm",
  );
  assert.throws(
    () => readSettings({ magnificationFactor: 0.99 }),
    (err) => err instanceof SettingsError && err.field === "magnificationFactor",
  );
  assert.throws(
    () => readSettings({ magnificationFactor: 0.5 }),
    (err) => err instanceof SettingsError && err.field === "magnificationFactor",
  );
  assert.throws(
    () => readSettings({ magnificationFactor: 2.5 }),
    (err) => err instanceof SettingsError && err.field === "magnificationFactor",
  );
  assert.throws(
    () => readSettings({ p1: [NaN, 10] }),
    (err) => err instanceof SettingsError && err.field === "p1",
  );
});
