import assert from "node:assert/strict";
import test from "node:test";
import { analyzeVcf } from "@neurodesk/genomics-core/vcf";
import { generateSyntheticVcf } from "@neurodesk/genomics-core/fixtures";

test("VCF Inspector filters PASS records and reports exact Ts/Tv = 2.0", async () => {
  const fx = generateSyntheticVcf();
  const res = await analyzeVcf(fx.bgzf, { passOnly: true });
  assert.equal(res.matchedRecords, 11);
  assert.equal(res.tsTvRatio, 2.0);
  assert.equal(res.typeCounts.snv, 9);
  assert.equal(res.typeCounts.ins, 1);
  assert.equal(res.typeCounts.del, 1);
});
