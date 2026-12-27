import assert from 'node:assert/strict';
import test from 'node:test';
import { NVImage as installed } from '../apps/niimath/node_modules/@niivue/niivue/build/niivue/index.js';
import { NVImage as mri2vid } from '../apps/mri2vid/web/js/vendor/niivue.js';
import { NVImage as qsmbly } from '../apps/qsmbly/niivue/index.js';

for (const [viewer, NVImage] of Object.entries({ installed, mri2vid, qsmbly })) {
  test(`${viewer} NiiVue preserves the last voxel of a signed 64-bit NIfTI image`, async () => {
    const header = installed.createNiftiHeader([2, 2, 2]);
    header.datatypeCode = 1024; // DT_INT64
    header.numBitsPerVoxel = 64;
    const voxels = new BigInt64Array([1n, 2n, 3n, 4n, 5n, 6n, 7n, -4294967297n]);
    const file = new File([header.toArrayBuffer(), voxels], 'int64.nii');

    const image = await NVImage.loadFromFile({ file });

    assert.deepEqual(Array.from(image.img), [1, 2, 3, 4, 5, 6, 7, -4294967297]);
  });
}
