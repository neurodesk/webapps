import assert from "node:assert/strict";
import test from "node:test";
import { analyzeDifferentialExpression } from "@neurodesk/genomics-core/de";
import { generateSyntheticExpressionDe } from "@neurodesk/genomics-core/fixtures-wave4";

test("Expression DE core recovers all 10 up and 10 down genes at FDR <= 0.05", async () => {
  const fx = generateSyntheticExpressionDe();
  const res = await analyzeDifferentialExpression(fx.counts.text, fx.design.text, {
    normalization: "median-of-ratios",
    fdrThreshold: 0.05,
    lfcThreshold: 1.0,
    minTotalCount: 10,
  });
  assert.equal(res.contrastLabel, "Treated vs Control");
  assert.equal(res.upRegulated, fx.truth.upGenes.length);
  assert.equal(res.downRegulated, fx.truth.downGenes.length);
  assert.equal(res.testedGeneCount, fx.truth.nGenes);
});
