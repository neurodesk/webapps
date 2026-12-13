import assert from "node:assert/strict";
import test from "node:test";
import { verifyPlasmidReads } from "@neurodesk/genomics-core/mapper";
import { generateSyntheticPlasmidVerify } from "@neurodesk/genomics-core/fixtures-wave4";

test("Plasmid Verify core detects implanted SNP and 3-bp deletion with origin-spanning reads", async () => {
  const fx = generateSyntheticPlasmidVerify();
  const res = await verifyPlasmidReads(fx.reference.text, fx.reads.text, { circular: true, minDepth: 3, minAltFraction: 0.25 });
  assert.match(res.verdict, /^VARIANTS FOUND/);
  assert.ok(res.originSpanningReads >= 4, `expected origin-spanning reads, got ${res.originSpanningReads}`);
  const snp = res.variants.find((v) => v.type === "SNP" && v.pos === fx.truth.snpPos1);
  assert.ok(snp, "expected implanted SNP");
  const del = res.variants.find((v) => v.type === "DEL");
  assert.ok(del, "expected implanted deletion");
  assert.ok(res.variantsVcf.includes("##fileformat=VCFv4.2"));
  assert.ok(res.consensusFasta.startsWith(">pSYN_Verify_consensus"));
});
