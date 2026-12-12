import assert from "node:assert/strict";
import test from "node:test";
import { analyzeGwasTable, parseDelimitedTable } from "@neurodesk/genomics-core/tables";
import { generateSyntheticGwas } from "@neurodesk/genomics-core/fixtures";

test("GWAS View detects 8 genome-wide hits led by rs100751 and lambda_GC near 1.0", async () => {
  const fx = generateSyntheticGwas();
  const table = await parseDelimitedTable(fx.text);
  const res = analyzeGwasTable(table);
  assert.equal(res.validRows, 3000);
  assert.equal(res.genomeWideCount, 8);
  assert.equal(res.topHits[0].snp, "rs100751");
  assert.ok(res.lambdaGc > 0.7 && res.lambdaGc < 1.3);
});
