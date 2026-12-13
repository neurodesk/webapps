import assert from "node:assert/strict";
import test from "node:test";
import { analyzePafSynteny } from "@neurodesk/genomics-core/synteny";
import { generateSyntheticPafSynteny } from "@neurodesk/genomics-core/fixtures-wave3";

test("Block Map core parses synthetic PAF with exact primary and inversion counts", async () => {
  const fx = generateSyntheticPafSynteny();
  const res = await analyzePafSynteny(new TextEncoder().encode(fx.paf.text), { primaryOnly: true });
  assert.equal(res.keptBlocks, 7);
  assert.equal(res.blocks.filter((b) => b.strand === "-").length, 2);
});
