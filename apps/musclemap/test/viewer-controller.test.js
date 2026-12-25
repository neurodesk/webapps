import assert from 'node:assert/strict';
import test from 'node:test';

import { MuscleMapViewer } from '../web/js/controllers/MuscleMapViewer.js';
import { FallbackNiftiPreview } from '../web/js/modules/fallback-nifti-preview.js';

test('maps class-index segmentation values to the same 8-bit colormap entries', () => {
  const segmentation = {
    id: 'segmentation',
    img: new Uint8Array([0, 100])
  };
  const nv = {
    volumes: [{}, segmentation],
    setColormap() {}
  };
  const viewer = new MuscleMapViewer({ nv });

  viewer.configureSegmentationVolume(1, 'musclemap');

  assert.equal(segmentation.cal_min, 0);
  assert.equal(segmentation.cal_max, 255);
  const lutIndex = Math.round(
    255 * (100 - segmentation.cal_min) / (segmentation.cal_max - segmentation.cal_min)
  );
  assert.equal(lutIndex, 100);
  assert.equal(segmentation.colormap, 'musclemap');
  assert.equal(segmentation.interpolation, false);
});

test('loadBaseVolume catches preview retry failures and records lastLoadError', async () => {
  const logs = [];
  const nv = {
    volumes: [],
    async loadFromFile() {
      throw new Error('Compressed input was truncated.');
    }
  };
  const viewer = new MuscleMapViewer({ nv, updateOutput: (msg) => logs.push(msg) });
  // A short invalid NIfTI buffer forces the 8-bit preview retry to fail too.
  const badFile = new File([new Uint8Array(64)], 'legs_trunc.nii');

  const loaded = await viewer.loadBaseVolume(badFile);

  assert.equal(loaded, false);
  assert.ok(viewer.lastLoadError instanceof Error);
  assert.ok(logs.some((line) => line.includes('Error loading legs_trunc.nii')));
});

test('FallbackNiftiPreview rejects truncated NIfTI voxel data', async () => {
  const preview = new FallbackNiftiPreview();
  const prevNifti = globalThis.nifti;
  globalThis.nifti = {
    isCompressed: () => false,
    readHeader: () => ({ dims: [3, 4, 4, 4], datatypeCode: 4, numBitsPerVoxel: 16, littleEndian: true, scl_slope: 1, scl_inter: 0 }),
    readImage: () => new ArrayBuffer(32), // header expects 4*4*4*2 = 128 bytes
  };
  try {
    await assert.rejects(
      () => preview.decodeNiftiForFallback(new File([new Uint8Array(400)], 'trunc.nii')),
      /truncated/i
    );
  } finally {
    globalThis.nifti = prevNifti;
  }
});
