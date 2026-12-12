import assert from "node:assert/strict";
import test from "node:test";
import { analyzeSpatialDataset } from "@neurodesk/genomics-core/singlecell";
import { generateSyntheticSpatial } from "@neurodesk/genomics-core/fixtures-wave3";

test("Spatial Map core computes high Moran I for patterned marker MBP across 144 synthetic spots", async () => {
  const fx = generateSyntheticSpatial();
  const res = await analyzeSpatialDataset({ coordsFile: fx.coords.text, countsFile: fx.counts.text, selectedGene: "MBP" });
  assert.equal(res.nSpots, 144);
  assert.equal(res.domains.length, 3);
  assert.ok(res.moransI > 0.75);
});
