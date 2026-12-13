import assert from "node:assert/strict";
import test from "node:test";
import { analyzeTree } from "@neurodesk/genomics-core/newick";
import { generateSyntheticNewick } from "@neurodesk/genomics-core/fixtures-wave2";

test("Tree View core parses synthetic Newick tree, joins metadata, and reroots at midpoint", async () => {
  const fx = generateSyntheticNewick();
  const res = await analyzeTree(fx.tree.text, { metadataFile: fx.metadata.text, rooting: "midpoint" });
  assert.equal(res.tipCount, fx.truth.tipCount);
  assert.equal(res.metadata.matchedCount, fx.truth.tipCount);
  assert.equal(res.groups.length, fx.truth.clades);
});
