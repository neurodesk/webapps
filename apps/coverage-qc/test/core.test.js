import assert from "node:assert/strict";
import test from "node:test";
import { analyzeBamCoverage } from "@neurodesk/genomics-core/indexed";
import { generateSyntheticBamCoverage } from "@neurodesk/genomics-core/fixtures-wave3";

test("Coverage QC core computes exact target depth and breadth from synthetic BAM+BAI+BED", async () => {
  const fx = generateSyntheticBamCoverage();
  const bed = new File([fx.bed.text], fx.bed.filename, { type: "text/plain" });
  const res = await analyzeBamCoverage(fx.bam.bytes, { baiSource: fx.bai.bytes, bedSource: bed, targetDepth: 20 });
  assert.ok(Math.abs(res.meanDepth - fx.truth.targetMeanDepth) < 1e-6);
  assert.ok(Math.abs(res.breadth20x - fx.truth.targetBreadth20x) < 1e-6);
  assert.equal(res.perTarget.length, 3);
});
