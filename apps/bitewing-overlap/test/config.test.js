// DOM-independent unit tests for Bitewing Contact Overlap config, validation, and presets.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  DEFAULTS,
  DISCLAIMER,
  SettingsError,
  buildDefaultContacts,
  buildPhantomPreset,
  formatPairLabel,
  readSettings,
} from "../src/config.js";

test("app config is valid kebab-case and frozen", () => {
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.equal(APP.id, "bitewing-overlap");
  assert.ok(Object.isFrozen(APP));
  assert.equal(
    DISCLAIMER,
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
});

test("readSettings returns defaults and accepts valid overrides", () => {
  const defaults = readSettings({});
  assert.deepEqual(defaults, DEFAULTS);

  const custom = readSettings({
    notation: "universal",
    axisMode: "horizontal",
    calibrationMode: "ruler",
    pixelsPerMm: 10,
    knownMm: 15,
    bandHalfPx: 16,
  });
  assert.equal(custom.notation, "universal");
  assert.equal(custom.axisMode, "horizontal");
  assert.equal(custom.calibrationMode, "ruler");
  assert.equal(custom.pixelsPerMm, 10);
  assert.equal(custom.knownMm, 15);
  assert.equal(custom.bandHalfPx, 16);
});

test("readSettings rejects invalid parameters with SettingsError pointing to the field", () => {
  assert.throws(
    () => readSettings({ notation: "unknown" }),
    (err) => err instanceof SettingsError && err.field === "notation",
  );
  assert.throws(
    () => readSettings({ axisMode: "diagonal" }),
    (err) => err instanceof SettingsError && err.field === "axisMode",
  );
  assert.throws(
    () => readSettings({ calibrationMode: "laser" }),
    (err) => err instanceof SettingsError && err.field === "calibrationMode",
  );
  assert.throws(
    () => readSettings({ pixelsPerMm: -1 }),
    (err) => err instanceof SettingsError && err.field === "pixelsPerMm",
  );
  assert.throws(
    () => readSettings({ knownMm: 0 }),
    (err) => err instanceof SettingsError && err.field === "knownMm",
  );
  assert.throws(
    () => readSettings({ bandHalfPx: 1 }),
    (err) => err instanceof SettingsError && err.field === "bandHalfPx",
  );
  assert.throws(
    () => readSettings({ bandHalfPx: 12.5 }),
    (err) => err instanceof SettingsError && err.field === "bandHalfPx",
  );
});

test("formatPairLabel converts FDI-stored teeth to Universal and Palmer cleanly", () => {
  assert.equal(formatPairLabel(46, 45, "fdi"), "46–45");
  assert.equal(formatPairLabel(46, 45, "universal"), "30–29");
  assert.equal(formatPairLabel(46, 45, "palmer"), "LR6–LR5");
  assert.equal(formatPairLabel(16, 15, "universal"), "3–4");
  assert.equal(formatPairLabel(16, 15, "palmer"), "UR6–UR5");
});

test("buildPhantomPreset matches generateBitewingPhantom truth and buildDefaultContacts scales to image size", () => {
  const preset = buildPhantomPreset();
  assert.equal(preset.pixelsPerMm, 10);
  assert.equal(preset.contacts.length, 3);
  assert.equal(preset.contacts[0].toothAFdi, 46);
  assert.equal(preset.contacts[0].toothBFdi, 45);
  assert.equal(preset.contacts[1].toothAFdi, 45);
  assert.equal(preset.contacts[1].toothBFdi, 44);
  assert.equal(preset.contacts[2].toothAFdi, 16);
  assert.equal(preset.contacts[2].toothBFdi, 15);
  assert.equal(preset.ruler.knownMm, 10);

  const generic = buildDefaultContacts(800, 600);
  assert.equal(generic.length, 3);
  for (const c of generic) {
    assert.ok(c.aLeft.x >= 0 && c.bRight.x <= 800);
    assert.ok(c.aLeft.y >= 0 && c.bRight.y <= 600);
  }
});
