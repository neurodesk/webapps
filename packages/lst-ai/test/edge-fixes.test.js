import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLstResults, computeAnnotatedStats, computeBinaryStats } from '../src/results.js';

test('CSV outputs preserve original positional columns and append 26-connected Num_Lesions_26 last', () => {
  const dims = [5, 5, 5];
  const idx = (x, y, z) => x + 5 * (y + 5 * z);
  // Two diagonally touching voxels: 2 components when 6-connected, 1 component when 26-connected.
  const mask = new Uint8Array(125);
  mask[idx(1, 1, 1)] = 1;
  mask[idx(2, 2, 2)] = 1;
  const annotated = new Uint8Array(125);
  annotated[idx(1, 1, 1)] = 3;
  annotated[idx(2, 2, 2)] = 3;

  const bin = computeBinaryStats(mask, dims, [1, 1, 1]);
  assert.equal(bin.numLesions, 2);
  assert.equal(bin.numLesions26, 1);
  assert.equal(bin.csv.split('\n')[0], 'Num_Lesions,Num_Vox,Lesion_Volume,Num_Lesions_26');
  assert.match(bin.csv, /\n2,2,2\.0000,1\n/);

  const ann = computeAnnotatedStats(annotated, dims, [1, 1, 1]);
  assert.equal(ann.csv.split('\n')[0], 'Region,Num_Lesions,Num_Vox,Lesion_Volume,Num_Lesions_26');
  const subcortical = ann.rows.find((r) => r.key === 'subcortical');
  assert.equal(subcortical.numLesions, 2);
  assert.equal(subcortical.numLesions26, 1);
  assert.match(ann.csv, /Subcortical,2,2,2\.0000,1/);

  const built = buildLstResults({
    flairVolume: { dims, affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] },
    mask,
    annotatedMask: annotated,
    probability: Float32Array.from(mask),
  });
  assert.equal(built.summary.count, 1);
  assert.equal(built.summary.count6, 2);
});

test('regional 26-connected counts come from the lesion table, keep 6-connected upstream counts, and exclude unclassified lesions', () => {
  const dims = [7, 7, 7];
  const idx = (x, y, z) => x + 7 * (y + 7 * z);
  const affine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];

  // Lesion 1 (edited multi-class): 2 face-adjacent periventricular voxels + 1 diagonally touching subcortical voxel.
  // Lesion 2 (unclassified): 1 voxel present in binary mask with annotatedMask === 0.
  const mask = new Uint8Array(7 ** 3);
  const annotated = new Uint8Array(7 ** 3);
  mask[idx(1, 1, 1)] = 1;
  mask[idx(2, 1, 1)] = 1;
  mask[idx(3, 2, 2)] = 1;
  annotated[idx(1, 1, 1)] = 1;
  annotated[idx(2, 1, 1)] = 1;
  annotated[idx(3, 2, 2)] = 3;
  mask[idx(5, 5, 5)] = 1;

  const built = buildLstResults({
    flairVolume: { dims, affine },
    mask,
    annotatedMask: annotated,
    probability: Float32Array.from(mask),
  });

  // Per-lesion table sees 2 26-connected lesions: 1 Periventricular (3 voxels) and 1 Unclassified (1 voxel).
  assert.equal(built.summary.count, 2);
  assert.equal(built.lesions.length, 2);
  assert.equal(built.lesions[0].region, 'Periventricular');
  assert.equal(built.lesions[1].region, 'Unclassified');

  // Regional 26-connected counts match the lesion table: Periventricular = 1, Subcortical = 0, unclassified omitted.
  const pv = built.summary.regions.find((r) => r.key === 'periventricular');
  const sc = built.summary.regions.find((r) => r.key === 'subcortical');
  assert.equal(pv.numLesions26, 1);
  assert.equal(sc.numLesions26, 0);
  const regionalSum26 = built.summary.regions.reduce((sum, r) => sum + r.numLesions26, 0);
  assert.equal(regionalSum26, 1);
  assert.ok(regionalSum26 < built.summary.count);

  // 6-connected upstream columns stay unchanged (each region counts its own 6-connected components).
  assert.equal(pv.numLesions, 1);
  assert.equal(pv.numVox, 2);
  assert.equal(sc.numLesions, 1);
  assert.equal(sc.numVox, 1);
  assert.match(built.annotatedStatsCsv, /Periventricular,1,2,2\.0000,1/);
  assert.match(built.annotatedStatsCsv, /Subcortical,1,1,1\.0000,0/);

  // Direct computeAnnotatedStats fallback (without lesions option) also merges the multi-class 26-connected lesion.
  const direct = computeAnnotatedStats(annotated, dims, [1, 1, 1]);
  assert.equal(direct.rows.find((r) => r.key === 'periventricular').numLesions26, 1);
  assert.equal(direct.rows.find((r) => r.key === 'subcortical').numLesions26, 0);
});
