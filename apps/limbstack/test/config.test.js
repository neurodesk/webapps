import assert from "node:assert/strict";
import test from "node:test";
import { APP } from "../src/config.js";

test("LimbStack MRI config exposes expected app metadata", () => {
  assert.equal(APP.id, "limbstack");
  assert.equal(APP.title, "LimbStack MRI");
  assert.match(APP.version, /^\d+\.\d+\.\d{8}$/);
});
