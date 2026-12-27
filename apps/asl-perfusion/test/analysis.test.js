import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

test("ASL Perfusion · Map perfusion", async () => {
  const { tables, images, details } = await analyze(
    { control: nii([2, 1, 1]), label: nii([1, 2, 1]), m0: nii([100, 100, 0]) },
    { delay: 0, duration: 1000, bloodT1: 1000, partition: 1, efficiency: 1, floor: 0 }
  );
  assert.equal(tables.metrics.columns.at(-1), "sd_definition");
  assert.equal(tables.metrics.rows[0].at(-1), "population");
  assert.equal(tables.metrics.rows[0][5], images.cbf.preview.data[0]);
  assert.deepEqual([...images.valid.preview.data.slice(0, 3)], [1, 1, 0]);
  assert.ok(Math.abs(images.cbf.preview.data[0] - 30 / (1 - Math.exp(-1))) < 0.0001);
  assert.equal(images.cbf.preview.data[1], -images.cbf.preview.data[0]);
  assert.equal(details?.warnings?.length ?? 0, 0);
});

test("warns when ASL timings look like seconds or control and label appear exchanged", async () => {
  // Timings in seconds (1.5, 1.6) instead of ms
  const secRes = await analyze(
    { control: nii([1010, 1015, 1020]), label: nii([1000, 1000, 1000]), m0: nii([1000, 1000, 1000]) },
    { delay: 1.5, duration: 1.6, bloodT1: 1650, partition: 0.9, efficiency: 0.72, floor: 0 }
  );
  assert.ok(secRes.details.warnings.some((w) => /seconds.*milliseconds/i.test(w)));
  assert.match(secRes.note, /seconds.*milliseconds/i);

  // Exchanged control and label -> majority negative CBF
  const swapRes = await analyze(
    { control: nii([990, 985, 992, 1002]), label: nii([1000, 1000, 1000, 1000]), m0: nii([1000, 1000, 1000, 1000]) },
    { delay: 1500, duration: 1600, bloodT1: 1650, partition: 0.9, efficiency: 0.72, floor: 0 }
  );
  assert.ok(swapRes.details.warnings.some((w) => /exchanged/i.test(w)));
  assert.match(swapRes.note, /exchanged/i);

  // Ordinary positive CBF with realistic ms timings emits no warnings
  const okRes = await analyze(
    { control: nii([1010, 1015, 1020]), label: nii([1000, 1000, 1000]), m0: nii([1000, 1000, 1000]) },
    { delay: 1500, duration: 1600, bloodT1: 1650, partition: 0.9, efficiency: 0.72, floor: 0 }
  );
  assert.equal(okRes.details?.warnings?.length ?? 0, 0);
});

test("ASL Perfusion excludes NaN M0 background voxels cleanly", async () => {
  const { images, note } = await analyze(
    {
      control: nii([2, 1, Number.NaN]),
      label: nii([1, 2, Number.NaN]),
      m0: nii([100, 100, Number.NaN]),
    },
    { delay: 0, duration: 1000, bloodT1: 1000, partition: 1, efficiency: 1, floor: 0 }
  );
  assert.deepEqual([...images.valid.preview.data.slice(0, 3)], [1, 1, 0]);
  assert.equal(images.cbf.preview.data[2], 0);
  assert.match(note, /Excluded 1 NaN voxel\./);
});
