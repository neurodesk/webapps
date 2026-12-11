// DOM-independent configuration and validation unit tests for Ceph Tracer.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  LANDMARK_DEFS,
  LANDMARK_IDS,
  PRESET_IDS,
  SettingsError,
  defaultLandmarksForSize,
  readSettings,
} from "../src/config.js";

test("app config is frozen and uses lowercase kebab-case id", () => {
  assert.ok(Object.isFrozen(APP));
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.equal(APP.id, "ceph-tracer");
  assert.equal(
    APP.disclaimer,
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
});

test("declares all 21 lateral cephalometric landmarks and all 6 presets", () => {
  assert.equal(LANDMARK_DEFS.length, 21);
  assert.deepEqual(LANDMARK_IDS, [
    "S", "N", "Po", "Or", "Ba", "Ar",
    "ANS", "PNS", "A", "B",
    "Pg", "Gn", "Me", "Go", "Co",
    "U1E", "U1A", "L1E", "L1A",
    "OP1", "OP2",
  ]);
  assert.deepEqual(PRESET_IDS, ["all", "steiner", "tweed", "downs", "mcnamara", "jarabak"]);
});

test("defaultLandmarksForSize places all 21 landmarks strictly inside image bounds", () => {
  const map = defaultLandmarksForSize(800, 600);
  for (const id of LANDMARK_IDS) {
    assert.ok(map[id], `missing ${id}`);
    assert.ok(map[id].x >= 0 && map[id].x < 800, `${id}.x out of bounds`);
    assert.ok(map[id].y >= 0 && map[id].y < 600, `${id}.y out of bounds`);
  }
});

test("readSettings validates presets, scales, ruler endpoints, and landmark overrides", () => {
  const defaults = readSettings({});
  assert.equal(defaults.preset, "all");
  assert.equal(defaults.pixelsPerMm, 0);
  assert.equal(defaults.rulerP1, null);
  assert.equal(defaults.rulerP2, null);

  const validRuler = readSettings({
    preset: "tweed",
    pixelsPerMm: 0,
    knownMm: 50,
    rulerP1: [430, 50],
    rulerP2: [430, 150],
    landmarksJson: JSON.stringify({ B: { x: 320, y: 365 } }),
  });
  assert.equal(validRuler.preset, "tweed");
  assert.deepEqual(validRuler.rulerP1, { x: 430, y: 50 });
  assert.deepEqual(validRuler.rulerP2, { x: 430, y: 150 });
  assert.deepEqual(validRuler.landmarkOverrides, { B: { x: 320, y: 365 } });

  assert.throws(() => readSettings({ preset: "unknown" }), SettingsError);
  assert.throws(() => readSettings({ pixelsPerMm: -1 }), SettingsError);
  assert.throws(() => readSettings({ pixelsPerMm: 2000 }), SettingsError);
  assert.throws(() => readSettings({ rulerP1: [0, 0], knownMm: 50 }), SettingsError);
  assert.throws(() => readSettings({ rulerP1: [0, 0], rulerP2: [10, 0], knownMm: 0 }), SettingsError);
  assert.throws(() => readSettings({ landmarksJson: "{bad json" }), SettingsError);
});
