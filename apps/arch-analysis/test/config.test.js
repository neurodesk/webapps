import test from "node:test";
import assert from "node:assert/strict";
import { regressionFixtures } from "../../../test-utils/example-fixtures.mjs";
import {
  DEFAULT_TOOTH_WIDTHS_MM,
  isVerifiedArchPhantom,
  validateToothWidths,
} from "../src/config.js";

test("each fixture is recognized only for the correct arch and matching content", () => {
  const [pair] = regressionFixtures("arch-analysis");
  const upper = pair.files.find((file) => file.role === "upper");
  const lower = pair.files.find((file) => file.role === "lower");
  for (const [file, other] of [[upper, lower], [lower, upper]]) {
    assert.equal(isVerifiedArchPhantom(file.role, file.name, file.sha256), true);
    assert.equal(isVerifiedArchPhantom(other.role, file.name, file.sha256), false);
    assert.equal(isVerifiedArchPhantom(file.role, other.name, file.sha256), false);
    assert.equal(isVerifiedArchPhantom(file.role, file.name, other.sha256), false);
  }
});

test("tooth widths accept the reference values and reject zero", () => {
  const valid = validateToothWidths(DEFAULT_TOOTH_WIDTHS_MM);
  assert.equal(valid["11"], 8.6);
  assert.throws(() => validateToothWidths({ ...DEFAULT_TOOTH_WIDTHS_MM, 11: 0 }), /between 2 and 20/);
});
