import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveSliceIndices } from '@neurodesk/mri2vid/pipeline.js';
import { loadedVolumeStatus, resetSliceRange } from '../../web/js/range_state.js';

test('resetSliceRange clears previous volume bounds so a smaller volume renders all slices', () => {
  const startInput = { value: '40' };
  const endInput = { value: '120' };
  const preview = { sliceIndices: [], total: 256, idx: 55 };

  resetSliceRange(startInput, endInput, preview);
  assert.equal(startInput.value, '');
  assert.equal(endInput.value, '');
  assert.equal(preview.idx, 0);

  // A 64-slice volume and a 1-slice volume both resolve their full slice counts.
  const sixtyFour = resolveSliceIndices(64, { start: null, end: null, step: 1 });
  assert.equal(sixtyFour.length, 64);
  const oneSlice = resolveSliceIndices(1, { start: null, end: null, step: 1 });
  assert.deepEqual(oneSlice, [0]);
});

test('loadedVolumeStatus suppresses the Loaded banner when refreshRange reported a range error', () => {
  assert.equal(
    loadedVolumeStatus({ label: 'sagacq.nii.gz', dims: [256, 256, 64], channels: 1, rangeError: false }),
    'Loaded sagacq.nii.gz · 256×256×64',
  );
  assert.equal(
    loadedVolumeStatus({ label: 'oneslice.nii.gz', dims: [64, 64, 1], channels: 1, rangeError: true }),
    null,
  );
});
