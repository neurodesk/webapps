// DOM-independent unit tests for Soft Profile configuration and settings validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SettingsError,
  defaultLandmarksForSize,
  parseLandmarkOverrides,
  readSettings,
} from "../src/config.js";

test("photo-only placement keeps all soft-tissue points and drops only the four skeletal points", () => {
  const photoOnly = defaultLandmarksForSize(800, 600, { includeSkeletal: false });
  assert.deepEqual(Object.keys(photoOnly), [
    "Gp",
    "Np",
    "Pn",
    "Cm",
    "Sn",
    "Ap",
    "Ls",
    "Stms",
    "Li",
    "Bp",
    "Pgp",
    "Mep",
  ]);
  const full = defaultLandmarksForSize(800, 600);
  const { Po, Or, N, B, ...softTissue } = full;
  assert.deepEqual(softTissue, photoOnly);
  for (const point of [Po, Or, N, B]) assert.ok(point);
  for (const pt of Object.values(full)) {
    assert.ok(pt.x >= 0 && pt.x < 800);
    assert.ok(pt.y >= 0 && pt.y < 600);
  }
});

test("readSettings validates calibration inputs and landmark overrides", () => {
  const defaults = readSettings({});
  assert.equal(defaults.pixelsPerMm, 0);
  assert.equal(defaults.knownMm, 0);
  assert.equal(defaults.rulerP1, null);
  assert.equal(defaults.rulerP2, null);
  assert.equal(defaults.omitSkeletal, false);

  const ruler = readSettings({
    knownMm: 50,
    rulerP1: [100, 500],
    rulerP2: [250, 500],
    omitSkeletal: true,
    landmarksJson: JSON.stringify({ Ls: [470, 365], Po: null }),
  });
  assert.deepEqual(ruler.rulerP1, { x: 100, y: 500 });
  assert.deepEqual(ruler.rulerP2, { x: 250, y: 500 });
  assert.equal(ruler.omitSkeletal, true);
  assert.deepEqual(ruler.landmarkOverrides, { Ls: { x: 470, y: 365 }, Po: null });

  assert.throws(() => readSettings({ pixelsPerMm: -1 }), SettingsError);
  assert.throws(() => readSettings({ pixelsPerMm: 2000 }), SettingsError);
  assert.throws(() => readSettings({ rulerP1: [10, 20] }), SettingsError);
  assert.throws(
    () => readSettings({ rulerP1: [10, 20], rulerP2: [110, 20], knownMm: 0 }),
    SettingsError,
  );
  assert.throws(() => parseLandmarkOverrides("{bad json"), SettingsError);
});
