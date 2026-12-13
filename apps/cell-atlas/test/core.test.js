import assert from "node:assert/strict";
import test from "node:test";
import { analyzeSingleCellDataset } from "@neurodesk/genomics-core/singlecell";
import { generateSyntheticSingleCell } from "@neurodesk/genomics-core/fixtures-wave3";

test("Cell Atlas core indexes 10x MatrixMarket bundle and recovers 3 lineage clusters", async () => {
  const fx = generateSyntheticSingleCell();
  const files = [
    new File([fx.matrixGz.bytes], fx.matrixGz.filename),
    new File([fx.barcodes.text], fx.barcodes.filename),
    new File([fx.features.text], fx.features.filename),
    new File([fx.embeddings.text], fx.embeddings.filename),
  ];
  const res = await analyzeSingleCellDataset({ files });
  assert.equal(res.nCells, 120);
  assert.equal(res.nGenes, 24);
  assert.equal(res.clusters.length, 3);
});
