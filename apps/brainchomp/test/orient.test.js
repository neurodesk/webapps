import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readNiftiVolumeAsync, writeNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';
import { applyWorldRemap, availableDirections, buildReorientMatrix, outputNames } from '../src/orient.js';

test('each pair of directions in the reorientation prompt gives a proper rotation when left is unknown', () => {
  const axes = ['RL', 'AP', 'SI'];
  assert.deepEqual(availableDirections([]), [...'RLAPSI']);
  for (const nose of availableDirections([])) {
    const remaining = axes.filter((axis) => !axis.includes(nose));
    assert.deepEqual(availableDirections([nose]), [...remaining.join('')]);
    for (const back of availableDirections([nose])) {
      const left = remaining.find((axis) => !axis.includes(back));
      assert.deepEqual(availableDirections([nose, back]), [...left]);
      const rotation = buildReorientMatrix([nose, back, '?']);
      if (nose === 'A' && back === 'S') continue; // The unchanged orientation has no remap.
      const [[a, b, c], [d, e, f], [g, h, i]] = rotation;
      const determinant = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
      assert.equal(determinant, 1, `${nose}, ${back}`);
    }
  }
});

test('saving a reoriented rodent scan rotates the sform origin and axes without reordering voxels', async () => {
  const data = Float32Array.of(1, 2, 3, 4, 5, 6, 7, 8);
  const source = [[1, 0, 0, 10], [0, 2, 0, 20], [0, 0, 3, 30], [0, 0, 0, 1]];
  // The on-screen anterior points inferiorly and superior points right.
  const remap = buildReorientMatrix(['I', 'R', '?']);
  const affine = applyWorldRemap(source, remap);
  const bytes = writeNiftiVolume({ data, dims: [2, 2, 2], affine, version: 1, transforms: null });
  const name = outputNames('mouse.nii.gz').reoriented;
  const file = new File([bytes], name);
  const volume = await readNiftiVolumeAsync(await file.arrayBuffer());
  assert.deepEqual(volume.affine, [[0, 0, 3, 30], [-1, 0, 0, -10], [0, -2, 0, -20], [0, 0, 0, 1]]);
  assert.deepEqual(volume.data, data);
  assert.equal(outputNames(file.name).reoriented, 'mouse_reoriented.nii');
});
