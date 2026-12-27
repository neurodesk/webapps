import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { writeNiftiVolume } from '../packages/components/src/file-io/nifti-volume.js';
import { inflateNifti as denoise } from '../packages/ants-denoise/src/index.js';
import { inflateNifti as layers } from '../packages/laynii/src/index.js';
import { gunzip as atlas } from '../packages/nii2tvx/src/index.js';
import { gunzipIfNeeded as diffusion } from '../packages/openads/src/volume.js';
import { gunzipBytes as phantom } from '../packages/phantomkit/src/nifti.js';
import { gunzip as pipeline } from '../packages/pipeline-drivers/src/files.js';
import { inflateNifti as register } from '../packages/registration/src/index.js';
import { decompressNifti as surface } from '../packages/samsrf/src/nifti.js';
import { readImage } from '../packages/sdc/src/syn/nifti.js';
import { greedyBackend } from '../packages/sdc/src/syn/greedy.js';
import { gunzipBytes as vessel } from '../packages/vesselcharter/src/volume.js';

test('scan readers preserve plain and compressed bytes and explain incomplete gzip input', async t => {
  const plain = new Uint8Array(writeNiftiVolume({
    data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
    dims: [2, 2, 2],
    affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
  }));
  const gzip = gzipSync(plain);
  const sdc = bytes => greedyBackend((method, args) => args.moving).resample({
    input: ['moving', bytes], reference: ['fixed', plain], transforms: [], interpolation: 'Linear',
  });
  const readers = { denoise, layers, atlas, diffusion, phantom, pipeline, register, surface, sdc, vessel };
  for (const [name, read] of Object.entries(readers)) {
    await t.test(name, async () => {
      assert.deepEqual(await read(plain), plain);
      assert.deepEqual(await read(gzip), plain);
      await assert.rejects(read(gzip.subarray(0, -4)), /truncated|damaged/i);
    });
  }
  assert.deepEqual((await readImage(gzip)).bytes, plain);
  const oversized = gzipSync(Buffer.concat([plain, Buffer.alloc(128 * 1024)]));
  await assert.rejects(surface(oversized), /NIfTI.*declared/);
  await assert.rejects(readImage(oversized), /NIfTI.*declared/);
  await assert.rejects(vessel(gzip, plain.length - 1), /maximum allowed size/);
});
