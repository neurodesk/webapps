import assert from "node:assert/strict";
import test from "node:test";
import { analyzeFastq } from "@neurodesk/genomics-core/fastq";
import { generateSyntheticFastq } from "@neurodesk/genomics-core/fixtures";

test("FASTQ QC computes exact counts, N50, adapters, and duplicates on synthetic fixture", async () => {
  const fx = generateSyntheticFastq();
  const res = await analyzeFastq(fx.gzipped);
  assert.equal(res.totalReads, 200);
  assert.equal(res.totalBases, 20000);
  assert.equal(res.n50, 100);
  assert.equal(res.phredOffset, 33);
  assert.equal(res.adapters[0].count, 10);
  assert.equal(res.duplicateReads, 10);
});
