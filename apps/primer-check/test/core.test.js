import assert from "node:assert/strict";
import test from "node:test";
import { analyzePrimers } from "@neurodesk/genomics-core/primers";
import { generateSyntheticPcrTemplate } from "@neurodesk/genomics-core/fixtures-wave2";

test("Primer Check core predicts exact 420 bp amplicon on synthetic template", async () => {
  const fx = generateSyntheticPcrTemplate();
  const res = await analyzePrimers(fx.template.text, {
    forwardPrimer: fx.forwardPrimer,
    reversePrimer: fx.reversePrimer,
  });
  assert.equal(res.amplicons.length, 1);
  assert.equal(res.amplicons[0].length, fx.truth.ampliconLength);
  assert.equal(res.amplicons[0].mismatches, 0);
});
