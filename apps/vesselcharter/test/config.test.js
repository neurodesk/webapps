import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PARAMETERS, TURBO_COLORMAP, sampleColormapRgba } from '@neurodesk/vesselcharter';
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

test('worker refuses greyscale scans at default threshold while accepting binary and multi-label integer vessel masks with a notice', async () => {
  assert.equal(shouldRequireBinary({ maskThreshold: 0 }), true);
  assert.equal(shouldRequireBinary({}), true);
  assert.equal(shouldRequireBinary({ maskThreshold: 150 }), false);

  // Wire worker.js directly with a minimal globalThis.self stub so changes to
  // worker.js's requireBinary forwarding are exercised end-to-end.
  const posted = [];
  const prevSelf = globalThis.self;
  globalThis.self = {
    postMessage(msg) {
      posted.push(msg);
    },
  };
  try {
    await import('../src/worker.js');
    const runWorker = async (bytes, parameters, baseName, explicitRequireBinary = undefined) => {
      posted.length = 0;
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      await globalThis.self.onmessage({
        data: {
          runId: 1,
          vesselBytes: copy,
          brainMaskBytes: null,
          parameters,
          ...(explicitRequireBinary !== undefined ? { requireBinary: explicitRequireBinary } : {}),
          baseName,
        },
      });
      return posted.find((m) => m.type === 'result' || m.type === 'error');
    };

    const dims = [16, 16, 16];
    const affine = [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ];
    const grey = new Float32Array(dims[0] * dims[1] * dims[2]);
    const prob = new Float32Array(dims[0] * dims[1] * dims[2]);
    const binary = new Uint8Array(dims[0] * dims[1] * dims[2]);
    const labels2 = new Uint8Array(dims[0] * dims[1] * dims[2]);
    const labels13 = new Uint8Array(dims[0] * dims[1] * dims[2]);
    for (let z = 3; z < 13; z += 1) {
      for (let y = 6; y < 10; y += 1) {
        for (let x = 6; x < 10; x += 1) {
          const idx = z * dims[0] * dims[1] + y * dims[0] + x;
          grey[idx] = 100 + z * 10 + x;
          prob[idx] = 0.2 + (z - 3) * 0.08;
          binary[idx] = 1;
          labels2[idx] = z < 8 ? 1 : 2;
          labels13[idx] = ((z - 3) * 4 + (x - 6)) % 13 + 1;
        }
      }
    }
    const greyBytes = new Uint8Array(writeNiftiVolume({ data: grey, dims, affine }, 'greyscale'));
    const probBytes = new Uint8Array(writeNiftiVolume({ data: prob, dims, affine }, 'prob'));
    const binaryBytes = new Uint8Array(writeNiftiVolume({ data: binary, dims, affine }, 'binary'));
    const labels2Bytes = new Uint8Array(writeNiftiVolume({ data: labels2, dims, affine }, 'labels2'));
    const labels13Bytes = new Uint8Array(writeNiftiVolume({ data: labels13, dims, affine }, 'labels13'));

    const defaultParams = { maskThreshold: 0, minComponentVoxels: 5, minSpurLengthMm: 0 };

    // Greyscale and fractional probability images are refused at default threshold=0.
    const greyRes = await runWorker(greyBytes, defaultParams, 'tof_crop.nii.gz');
    assert.equal(greyRes.type, 'error');
    assert.match(greyRes.message, /greyscale image rather than a binary vessel mask/);

    const probRes = await runWorker(probBytes, defaultParams, 'prob.nii.gz');
    assert.equal(probRes.type, 'error');
    assert.match(probRes.message, /greyscale image rather than a binary vessel mask/);

    // Ordinary binary mask control passes with no multi-label warning.
    const binRes = await runWorker(binaryBytes, defaultParams, 'mask.nii.gz');
    assert.equal(binRes.type, 'result');
    assert.equal(binRes.reportData.summary.network.segmentCount, 1);
    assert.equal(binRes.reportData.summary.input.distinctLabelCount, undefined);

    // 2-label (artery/vein) and 13-label (TopCoW-style) integer masks pass with the same geometry and a notice.
    const label2Res = await runWorker(labels2Bytes, defaultParams, 'artery_vein.nii.gz');
    assert.equal(label2Res.type, 'result');
    assert.equal(label2Res.reportData.summary.network.segmentCount, 1);
    assert.equal(label2Res.reportData.summary.input.distinctLabelCount, 2);
    assert.ok(label2Res.reportData.summary.warnings.some((w) => /2 integer labels/.test(w)));

    const label13Res = await runWorker(labels13Bytes, defaultParams, 'topcow13.nii.gz');
    assert.equal(label13Res.type, 'result');
    assert.equal(label13Res.reportData.summary.network.segmentCount, 1);
    assert.equal(label13Res.reportData.summary.input.distinctLabelCount, 13);
    assert.ok(label13Res.reportData.summary.warnings.some((w) => /13 integer labels/.test(w)));

    // Explicit positive threshold still allows thresholding a greyscale volume.
    const thresholdParams = { maskThreshold: 150, minComponentVoxels: 5, minSpurLengthMm: 0 };
    const greyOut = await runWorker(greyBytes, thresholdParams, 'tof_crop.nii.gz', shouldRequireBinary(thresholdParams));
    assert.equal(greyOut.type, 'result');
    assert.ok(greyOut.reportData.summary.network.segmentCount >= 1);
  } finally {
    globalThis.self = prevSelf;
  }
});
