import test from "node:test";
import assert from "node:assert/strict";
import { fieldMapSettings } from "../src/index.js";

test("AFI uses the two excitation times even when the series reports a different generic TR", () => {
  const both = { RepetitionTimeExcitation: [0.02, 0.1], RepetitionTime: 0.12 };
  const pair = fieldMapSettings(both, both);
  assert.equal(pair.tr1Ms, 20);
  assert.equal(pair.tr2Ms, 100);
  assert.equal(fieldMapSettings(both, { RepetitionTime: 0.12 }).tr2Ms, 100);
  const separate = fieldMapSettings(
    { RepetitionTimeExcitation: 0.02, RepetitionTimeMs: 120, RepetitionTime2: 0.1 },
    { RepetitionTimeExcitation: 0.09, RepetitionTime: 0.12 }
  );
  assert.equal(separate.tr1Ms, 20);
  assert.equal(separate.tr2Ms, 90);
});

test("dual-echo timing preserves echo order and converts seconds to milliseconds", () => {
  const first = { EchoTime: 0.002, MagneticFieldStrength: 1.5 };
  const second = { EchoTime: 0.006 };
  assert.equal(fieldMapSettings(first, second).deltaTeMs, 4);
  assert.ok(fieldMapSettings(second, first).deltaTeMs < 0);
  assert.equal(fieldMapSettings(first).deltaTeMs, undefined);
  assert.equal(fieldMapSettings({ EchoTime1: 0.003, EchoTime2: 0.005 }).deltaTeMs, 2);
});
