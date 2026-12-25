import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PARAMETERS, TURBO_COLORMAP, characterizeVesselNifti, sampleColormapRgba } from '@neurodesk/vesselcharter';
import { writeNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';
import {
  APP,
  DEFAULT_DIAMETER_COLORMAP,
  DIAMETER_COLORMAPS,
  SKELETON_COLORMAP,
  SKELETON_LEGEND_ITEMS,
  buildColorMapCssGradient,
  formatDiameterTicks,
  shouldRequireBinary,
} from '../src/config.js';

test('app config matches automation contract and shared parameter schema', async () => {
  assert.equal(APP.id, 'vesselcharter');
  assert.equal(APP.title, 'VesselCharter');
  const automation = JSON.parse(await readFile(new URL('../automation.json', import.meta.url), 'utf8'));
  assert.equal(automation.app, APP.id);
  assert.equal(automation.defaultOperation, 'characterize');
  const opParams = automation.operations.characterize.parameters;
  assert.deepEqual(Object.keys(opParams).sort(), Object.keys(PARAMETERS).sort());
  for (const key of Object.keys(PARAMETERS)) {
    assert.equal(opParams[key].default, PARAMETERS[key].default, `Default mismatch for ${key}`);
  }
});

test('diameter colormap helpers interpolate control points and format mm ticks', () => {
  assert.ok(DIAMETER_COLORMAPS.some((c) => c.id === DEFAULT_DIAMETER_COLORMAP));
  assert.deepEqual(sampleColormapRgba(TURBO_COLORMAP, 0), [48, 18, 59, 255]);
  assert.deepEqual(sampleColormapRgba(TURBO_COLORMAP, 1), [122, 4, 3, 255]);
  const gradient = buildColorMapCssGradient(TURBO_COLORMAP, 4);
  assert.match(gradient, /^linear-gradient\(to right, rgb\(48 18 59\) 0\.0%, .* rgb\(122 4 3\) 100\.0%\)$/);

  const clippedTicks = formatDiameterTicks(0.23, 4.34, { dataMaxMm: 5.19 });
  assert.equal(clippedTicks.length, 5);
  assert.equal(clippedTicks[0], '0.23');
  assert.equal(clippedTicks[4], '≥ 4.34 mm');

  const unclippedTicks = formatDiameterTicks(0.25, 4.0, { dataMaxMm: 4.0 });
  assert.equal(unclippedTicks[4], '4.00 mm');

  assert.equal(SKELETON_LEGEND_ITEMS.length, 4);
  assert.equal(SKELETON_COLORMAP.I.length, 5);
});

test('default mask threshold enforces binary input so greyscale scans are refused unless thresholded', async () => {
  assert.equal(shouldRequireBinary({ maskThreshold: 0 }), true);
  assert.equal(shouldRequireBinary({}), true);
  assert.equal(shouldRequireBinary({ maskThreshold: 150 }), false);

  const dims = [16, 16, 16];
  const grey = new Float32Array(dims[0] * dims[1] * dims[2]);
  const binary = new Uint8Array(dims[0] * dims[1] * dims[2]);
  for (let z = 3; z < 13; z += 1) {
    for (let y = 6; y < 10; y += 1) {
      for (let x = 6; x < 10; x += 1) {
        const idx = z * dims[0] * dims[1] + y * dims[0] + x;
        grey[idx] = 100 + z * 10 + x;
        binary[idx] = 1;
      }
    }
  }
  const affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const greyBytes = new Uint8Array(writeNiftiVolume({ data: grey, dims, affine }, 'greyscale'));
  const binaryBytes = new Uint8Array(writeNiftiVolume({ data: binary, dims, affine }, 'binary'));

  const defaultParams = { maskThreshold: 0, minComponentVoxels: 5, minSpurLengthMm: 0 };
  await assert.rejects(
    characterizeVesselNifti({
      vesselBytes: greyBytes,
      parameters: defaultParams,
      requireBinary: shouldRequireBinary(defaultParams),
      baseName: 'tof_crop.nii.gz',
    }),
    /greyscale image rather than a binary vessel mask/,
  );

  // Ordinary binary mask still passes at default maskThreshold=0.
  const binOut = await characterizeVesselNifti({
    vesselBytes: binaryBytes,
    parameters: defaultParams,
    requireBinary: shouldRequireBinary(defaultParams),
    baseName: 'mask.nii.gz',
  });
  assert.equal(binOut.result.summary.network.segmentCount, 1);

  // Explicit positive threshold still allows thresholding a greyscale volume.
  const thresholdParams = { maskThreshold: 150, minComponentVoxels: 5, minSpurLengthMm: 0 };
  const greyOut = await characterizeVesselNifti({
    vesselBytes: greyBytes,
    parameters: thresholdParams,
    requireBinary: shouldRequireBinary(thresholdParams),
    baseName: 'tof_crop.nii.gz',
  });
  assert.ok(greyOut.result.summary.network.segmentCount >= 1);
});
