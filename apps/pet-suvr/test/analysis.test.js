import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("PET SUVR · Calculate SUVR", async () => {
  const { tables, images } = await analyze({ image: nii([1, 3, 4]), labels: nii([1, 1, 2]) }, { reference: 1 });
  assert.equal(tables.metrics.columns.at(-1), "sd_definition");
  assert.equal(tables.metrics.rows[0].at(-1), "population");
  assert.equal(tables.metrics.rows[0][5], 0.5);
  assert.deepEqual([...images.suvr.preview.data.slice(0, 3)], [0.5, 1.5, 2]);
  await assert.rejects(analyze({ image: nii([0, 2]), labels: nii([1, 2]) }, { reference: 1 }), /positive/);
});

test("PET SUVR treats NaN background voxels as missing and records the exclusion count", async () => {
  const { images, note } = await analyze(
    { image: nii([1, 3, 4, Number.NaN]), labels: nii([1, 1, 2, 0]) },
    { reference: 1 }
  );
  assert.deepEqual([...images.suvr.preview.data.slice(0, 4)], [0.5, 1.5, 2, 0]);
  assert.match(note, /Excluded 1 NaN voxel/);
});
