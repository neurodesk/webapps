// DOM-independent configuration & strict phantom guard unit tests for PA Ceph.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  APP,
  LANDMARK_DEFS,
  LANDMARK_IDS,
  SYNTHETIC_EXAMPLE_FILENAME,
  SYNTHETIC_EXAMPLE_SHA256,
  SettingsError,
  defaultLandmarksForSize,
  isVerifiedSyntheticPaPhantom,
  readSettings,
} from "../src/config.js";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);

test("app config is frozen with lowercase kebab-case id and 19 PA landmarks", () => {
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.equal(APP.id, "pa-ceph");
  assert.ok(Object.isFrozen(APP));
  assert.equal(LANDMARK_DEFS.length, 19);
  assert.equal(new Set(LANDMARK_IDS).size, 19);
  assert.deepEqual(LANDMARK_IDS, [
    "Cg",
    "ZR",
    "ZL",
    "ZA_R",
    "ZA_L",
    "CoR",
    "CoL",
    "JR",
    "JL",
    "ANS",
    "UMR",
    "UML",
    "LMR",
    "LML",
    "U1",
    "L1",
    "AgR",
    "AgL",
    "Me",
  ]);
});

test("strict phantom guard requires BOTH exact filename and exact SHA-256", () => {
  assert.equal(
    isVerifiedSyntheticPaPhantom(SYNTHETIC_EXAMPLE_FILENAME, SYNTHETIC_EXAMPLE_SHA256),
    true,
  );
  assert.equal(
    isVerifiedSyntheticPaPhantom("SYNTHETIC-PA-CEPH.PNG", SYNTHETIC_EXAMPLE_SHA256.toUpperCase()),
    true,
  );
  assert.equal(
    isVerifiedSyntheticPaPhantom("renamed-pa-ceph.png", SYNTHETIC_EXAMPLE_SHA256),
    false,
  );
  assert.equal(
    isVerifiedSyntheticPaPhantom(SYNTHETIC_EXAMPLE_FILENAME, "0".repeat(64)),
    false,
  );
  assert.equal(isVerifiedSyntheticPaPhantom(null, SYNTHETIC_EXAMPLE_SHA256), false);
});

test("defaultLandmarksForSize respects image bounds and mirrors horizontally when toggled", () => {
  const std = defaultLandmarksForSize(640, 720, { viewerLeftIsPatientRight: true });
  const mirrored = defaultLandmarksForSize(640, 720, { viewerLeftIsPatientRight: false });
  assert.ok(std.ZR.x < std.ZL.x);
  assert.ok(mirrored.ZR.x > mirrored.ZL.x);
  assert.ok(Math.abs(std.ZR.x + mirrored.ZR.x - 640) < 0.2);
  assert.equal(std.Cg.x, 320);
  assert.equal(mirrored.Cg.x, 320);
});

test("readSettings validates MSR mode, calibration parameters, and landmarksJson", () => {
  const ok = readSettings({
    msrMode: "cg-ans",
    viewerLeftIsPatientRight: false,
    calibrationMode: "ruler",
    knownMm: 50,
    rulerP1: [408, 686],
    rulerP2: [608, 686],
    landmarksJson: JSON.stringify({ Me: { x: 340, y: 604 } }),
  });
  assert.equal(ok.msrMode, "cg-ans");
  assert.equal(ok.viewerLeftIsPatientRight, false);
  assert.equal(ok.calibrationMode, "ruler");
  assert.deepEqual(ok.landmarkOverrides, { Me: { x: 340, y: 604 } });

  assert.throws(() => readSettings({ msrMode: "invalid" }), SettingsError);
  assert.throws(() => readSettings({ calibrationMode: "bogus" }), SettingsError);
  assert.throws(
    () => readSettings({ calibrationMode: "manual", pixelsPerMm: 0 }),
    SettingsError,
  );
  assert.throws(
    () => readSettings({ calibrationMode: "ruler", rulerP1: [0, 0], knownMm: 50 }),
    SettingsError,
  );
  assert.throws(() => readSettings({ landmarksJson: "{not-json" }), SettingsError);
});

test("automation.json omits default on optional calibration overrides so DICOM spacing is never clobbered", () => {
  const params = automation.operations.analyze.parameters;
  for (const key of ["calibrationMode", "pixelsPerMm", "knownMm", "rulerP1", "rulerP2"]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(params[key], "default"),
      false,
      `${key} must not specify a default in automation.json`,
    );
  }
});
