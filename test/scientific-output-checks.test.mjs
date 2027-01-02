import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectScientificImage } from '../scripts/lib/scientific-output-checks.mjs';
import { syntheticNifti } from '../test-utils/nifti-fixture.mjs';

function nifti(data, frames = 1) {
  return syntheticNifti({ dims: [2, 2, 2, frames], spacing: [1, 1, 1], data });
}

test('scientific output verification accepts 3D images and full 4D diffusion series', async () => {
  assert.deepEqual(await inspectScientificImage(nifti(Array(8).fill(1))), { dims: [2, 2, 2], frames: 1, voxels: 8 });
  assert.deepEqual(await inspectScientificImage(nifti(Array(16).fill(1), 2)), { dims: [2, 2, 2], frames: 2, voxels: 16 });
});

test('scientific output verification checks later diffusion frames', async () => {
  await assert.rejects(inspectScientificImage(nifti([...Array(15).fill(1), Number.NaN], 2)), /finite voxel values/);
  await assert.rejects(inspectScientificImage(nifti([...Array(15).fill(1), Infinity], 2)), /finite voxel values/);
});

test('mask verification rejects nonbinary output in any frame', async () => {
  await inspectScientificImage(nifti(Array(8).fill(1)), 'neuro:mask');
  await assert.rejects(inspectScientificImage(nifti([...Array(15).fill(1), 2], 2), 'neuro:mask'), /binary/);
});
