import assert from "node:assert/strict";
import test from "node:test";
import { analyzeVariantEffects } from "@neurodesk/genomics-core/variants-effects";
import { generateSyntheticVariantEffects } from "@neurodesk/genomics-core/fixtures-wave3";

test("Variant Effects core summarizes synthetic VEP CSQ impact counts accurately", async () => {
  const fx = generateSyntheticVariantEffects();
  const res = await analyzeVariantEffects(fx.vcfGz.bytes, { pickWorst: true });
  assert.equal(res.annotationSource, "VEP");
  assert.equal(res.impactCounts.HIGH, 3);
  assert.equal(res.impactCounts.MODERATE, 6);
  assert.equal(res.matchedCount, 16);
});
