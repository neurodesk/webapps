import test from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  DEFAULT_TOOTH_WIDTHS_MM,
  isVerifiedArchPhantom,
  PHANTOM_GUARDS,
  validateToothWidths,
} from "../src/config.js";

test("APP config is frozen and phantom guard requires exact name and SHA-256", () => {
  assert.equal(APP.id, "arch-analysis");
  assert.equal(Object.isFrozen(APP), true);
  assert.equal(
    isVerifiedArchPhantom("upper", PHANTOM_GUARDS.upper.name, PHANTOM_GUARDS.upper.sha256),
    true,
  );
  assert.equal(
    isVerifiedArchPhantom("upper", "renamed.stl", PHANTOM_GUARDS.upper.sha256),
    false,
  );
  const valid = validateToothWidths(DEFAULT_TOOTH_WIDTHS_MM);
  assert.equal(valid["11"], 8.6);
  assert.throws(() => validateToothWidths({ ...DEFAULT_TOOTH_WIDTHS_MM, 11: 0 }), /between 2 and 20/);
});
