import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveSliceIndices } from '@neurodesk/mri2vid/pipeline.js';
import {
  bindMosaicReduceChange,
  loadedVolumeStatus,
  resetSliceRange,
  shouldResetSliceRange,
} from '../../web/js/range_state.js';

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

test('changing 4D mosaic reduction keeps the typed slice range while loading a different series resets it', () => {
  const seriesA = { id: 'series-a', label: 'bold_mosaic' };
  const seriesB = { id: 'series-b', label: 'sagacq.nii.gz' };
  const startInput = { value: '1' };
  const endInput = { value: '3' };
  const preview = { idx: 1 };

  let currentSource = seriesA;
  let selectedId = seriesA.id;
  const reloads = [];

  const selectMock = {
    listeners: new Map(),
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    },
    dispatch(type) {
      this.listeners.get(type)?.();
    },
  };

  bindMosaicReduceChange(selectMock, () => selectedId, (id, opts) => {
    reloads.push({ id, opts });
    if (shouldResetSliceRange(currentSource, seriesA, opts)) {
      resetSliceRange(startInput, endInput, preview);
    }
  });

  // Changing 4D reduction triggers reload with keepRange=true and leaves 1..3 intact.
  selectMock.dispatch('change');
  assert.deepEqual(reloads, [{ id: 'series-a', opts: { keepRange: true } }]);
  assert.equal(startInput.value, '1');
  assert.equal(endInput.value, '3');

  // Switching to a different series resets the slice range.
  assert.equal(shouldResetSliceRange(seriesA, seriesB), true);
  if (shouldResetSliceRange(seriesA, seriesB)) {
    resetSliceRange(startInput, endInput, preview);
  }
  assert.equal(startInput.value, '');
  assert.equal(endInput.value, '');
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
