// DOM-independent configuration and validation unit tests for Ceph Tracer.
import { test } from "node:test";
import assert from "node:assert/strict";
import automation from "../automation.json" with { type: "json" };
import {
  SettingsError,
  defaultLandmarksForSize,
  readSettings,
} from "../src/config.js";

test("all lateral landmarks can be loaded back as overrides for each automation preset", () => {
  const map = defaultLandmarksForSize(800, 600);
  assert.deepEqual(Object.keys(map), [
    "S", "N", "Po", "Or", "Ba", "Ar",
    "ANS", "PNS", "A", "B",
    "Pg", "Gn", "Me", "Go", "Co",
    "U1E", "U1A", "L1E", "L1A",
    "OP1", "OP2",
  ]);
  for (const preset of automation.operations.analyze.parameters.preset.enum) {
    const settings = readSettings({ preset, landmarksJson: JSON.stringify(map) });
    assert.equal(settings.preset, preset);
    assert.deepEqual(settings.landmarkOverrides, map);
  }
  for (const id of Object.keys(map)) {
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
