// DOM-independent configuration & strict phantom guard unit tests for PA Ceph.
import { test } from "node:test";
import assert from "node:assert/strict";
import fixtures from "../../../test/example-fixtures/pa-ceph.json" with { type: "json" };
import { assertDentalPhantom } from "../../../test-utils/dental-phantom.mjs";
import { readFileSync } from "node:fs";
import {
  SettingsError,
  defaultLandmarksForSize,
  isVerifiedSyntheticPaPhantom,
  readSettings,
} from "../src/config.js";

const automation = JSON.parse(
  readFileSync(new URL("../automation.json", import.meta.url), "utf8"),
);

test("mirroring the 19 PA landmarks preserves height and reverses horizontal position", () => {
  const std = defaultLandmarksForSize(640, 720, { viewerLeftIsPatientRight: true });
  const mirrored = defaultLandmarksForSize(640, 720, { viewerLeftIsPatientRight: false });
  assert.deepEqual(Object.keys(std), [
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
  assert.ok(std.ZR.x < std.ZL.x);
  for (const [id, point] of Object.entries(std)) {
    assert.ok(Math.abs(point.x + mirrored[id].x - 640) < 0.2, id);
    assert.equal(point.y, mirrored[id].y, id);
  }
});

test("only the matching pa-ceph fixture activates phantom defaults", () => {
  const { name, sha256 } = assertDentalPhantom(fixtures[0], isVerifiedSyntheticPaPhantom);
  assert.equal(isVerifiedSyntheticPaPhantom("scans/" + name.toUpperCase(), sha256.toUpperCase()), true);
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
