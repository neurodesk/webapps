import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLstResults, computeAnnotatedStats, computeBinaryStats } from '../src/results.js';

test('n-seg-1-08: CSV outputs include both 6-connected Num_Lesions and 26-connected Num_Lesions_26', () => {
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
  assert.equal(bin.csv.split('\n')[0], 'Num_Lesions,Num_Lesions_26,Num_Vox,Lesion_Volume');
  assert.match(bin.csv, /\n2,1,2,2\.0000\n/);

  const ann = computeAnnotatedStats(annotated, dims, [1, 1, 1]);
  assert.equal(ann.csv.split('\n')[0], 'Region,Num_Lesions,Num_Lesions_26,Num_Vox,Lesion_Volume');
  const subcortical = ann.rows.find((r) => r.key === 'subcortical');
  assert.equal(subcortical.numLesions, 2);
  assert.equal(subcortical.numLesions26, 1);
  assert.match(ann.csv, /Subcortical,2,1,2,2\.0000/);

  const built = buildLstResults({
    flairVolume: { dims, affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] },
    mask,
    annotatedMask: annotated,
    probability: Float32Array.from(mask),
  });
  assert.equal(built.summary.count, 1);
  assert.equal(built.summary.count6, 2);
});
