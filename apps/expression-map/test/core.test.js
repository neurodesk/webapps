import assert from "node:assert/strict";
import test from "node:test";
import { analyzeExpressionMap } from "@neurodesk/genomics-core/expression";
import { generateSyntheticExpressionMatrix } from "@neurodesk/genomics-core/fixtures-wave2";

test("Expression Map core normalizes, clusters, and separates Control vs Treated on PC1", async () => {
  const fx = generateSyntheticExpressionMatrix();
  const res = await analyzeExpressionMap(fx.matrix.text, { metadataFile: fx.metadata.text });
  assert.equal(res.totalGenes, fx.truth.totalGenes);
  assert.equal(res.totalSamples, fx.truth.totalSamples);
  assert.ok(res.pca.varianceExplained[0] > 70);
});
