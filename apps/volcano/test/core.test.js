import assert from "node:assert/strict";
import test from "node:test";
import { analyzeVolcanoTable, parseDelimitedTable } from "@neurodesk/genomics-core/tables";
import { generateSyntheticVolcano } from "@neurodesk/genomics-core/fixtures";

test("Volcano & MA classifies 5 up and 4 down hits with FKBP5 top hit", async () => {
  const fx = generateSyntheticVolcano();
  const table = await parseDelimitedTable(fx.text);
  const res = analyzeVolcanoTable(table, { fcThreshold: 1, pThreshold: 0.05 });
  assert.equal(res.upCount, 5);
  assert.equal(res.downCount, 4);
  assert.equal(res.topHits[0].gene, "FKBP5");
});
