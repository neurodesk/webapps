// DOM-independent unit tests for Soft Profile configuration and settings validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  LANDMARK_DEFS,
  LANDMARK_IDS,
  PHANTOM_FILENAME,
  PHANTOM_PX_PER_MM,
  PHANTOM_SHA256,
  SKELETAL_IDS,
  SOFT_TISSUE_IDS,
  SettingsError,
  defaultLandmarksForSize,
  parseLandmarkOverrides,
  readSettings,
} from "../src/config.js";

test("app config is frozen with lowercase kebab-case id and pinned phantom constants", () => {
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.equal(APP.id, "soft-profile");
  assert.ok(Object.isFrozen(APP));
  assert.equal(PHANTOM_FILENAME, "synthetic-soft-profile.png");
  assert.equal(
    PHANTOM_SHA256,
    "098cc3427256cb86fb03cd411ff0276856372b41f6fcdc4b86e6a9a053294e3f",
  );
  assert.equal(PHANTOM_PX_PER_MM, 3.0);
});

test("landmark catalog defines 12 soft-tissue + 4 optional skeletal landmarks", () => {
  assert.equal(LANDMARK_DEFS.length, 16);
  assert.equal(LANDMARK_IDS.length, 16);
  assert.equal(SOFT_TISSUE_IDS.length, 12);
  assert.equal(SKELETAL_IDS.length, 4);
  assert.deepEqual(SKELETAL_IDS, ["Po", "Or", "N", "B"]);
  assert.deepEqual(SOFT_TISSUE_IDS, [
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
});

test("defaultLandmarksForSize generates in-bounds landmarks with optional skeletal toggle", () => {
  const full = defaultLandmarksForSize(800, 600);
  assert.equal(Object.keys(full).length, 16);
  for (const pt of Object.values(full)) {
    assert.ok(pt.x >= 0 && pt.x < 800);
    assert.ok(pt.y >= 0 && pt.y < 600);
  }

  const photoOnly = defaultLandmarksForSize(800, 600, { includeSkeletal: false });
  assert.equal(Object.keys(photoOnly).length, 12);
  for (const id of SKELETAL_IDS) {
    assert.equal(photoOnly[id], undefined);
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
