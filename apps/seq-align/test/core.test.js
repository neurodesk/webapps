import assert from "node:assert/strict";
import test from "node:test";
import { analyzeMsaText } from "@neurodesk/genomics-core/msa";
import { generateSyntheticMsa } from "@neurodesk/genomics-core/fixtures-wave2";

test("Seq Align core analyzes synthetic protein MSA with exact dimensions and identity", () => {
  const fx = generateSyntheticMsa();
  const res = analyzeMsaText(fx.alignment.text);
  assert.equal(res.alphabet, "protein");
  assert.equal(res.sequenceCount, fx.truth.sequenceCount);
  assert.equal(res.columnCount, fx.truth.columnCount);
  assert.equal(res.identityMatrix.values[0][1], 100);
});
