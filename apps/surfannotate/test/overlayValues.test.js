import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateOverlayLength, extractOverlayFrame, finiteRange, robustRange
} from '../src/io/overlayValues.js';
import { readCurvFrames } from '../src/io/freesurferCurv.js';

function makeCurv(values, { vertexCount = values.length, frames = 1 } = {}) {
  const buffer = new ArrayBuffer(15 + values.length * 4);
  const view = new DataView(buffer);
  view.setUint8(0, 255);
  view.setUint8(1, 255);
  view.setUint8(2, 255);
  view.setUint32(3, vertexCount, false);
  view.setUint32(7, vertexCount * 2, false);
  view.setUint32(11, frames, false);
  values.forEach((value, at) => view.setFloat32(15 + at * 4, value, false));
  return buffer;
}

test('multi-map overlays whose length is a whole multiple of vertexCount are accepted', () => {
  assert.equal(validateOverlayLength(10242, 10242), 1);
  assert.equal(validateOverlayLength(30726, 10242), 3);
  assert.throws(() => validateOverlayLength(30725, 10242), /different mesh/);
  assert.throws(() => validateOverlayLength(0, 10242), /different mesh/);
});

test('extractOverlayFrame selects each map cleanly without cross-talk', () => {
  const maps = new Float32Array([
    2.9, 3.0, 2.2,
    0.1, 0.2, 0.3,
    -1.0, 0.0, 1.0
  ]);
  assert.deepEqual([...extractOverlayFrame(maps, 3, 0)].map((v) => Number(v.toFixed(2))), [2.9, 3.0, 2.2]);
  assert.deepEqual([...extractOverlayFrame(maps, 3, 1)].map((v) => Number(v.toFixed(2))), [0.1, 0.2, 0.3]);
  assert.deepEqual([...extractOverlayFrame(maps, 3, 2)].map((v) => Number(v.toFixed(2))), [-1.0, 0.0, 1.0]);
  // Out-of-range frame indices clamp safely to the available maps.
  assert.deepEqual([...extractOverlayFrame(maps, 3, 99)].map((v) => Number(v.toFixed(2))), [-1.0, 0.0, 1.0]);
});

test('readCurvFrames preserves real units and survives NaN at vertex 0', () => {
  const thickness = [NaN, 2.901, 2.98, 2.2, 3.534, 0.0];
  const parsed = readCurvFrames(makeCurv(thickness), thickness.length);
  assert.equal(parsed.frameCount, 1);
  assert.ok(Number.isNaN(parsed.values[0]));
  assert.ok(Math.abs(parsed.values[1] - 2.901) < 1e-3);
  assert.ok(Math.abs(parsed.values[2] - 2.98) < 1e-3);
  assert.ok(Math.abs(parsed.values[3] - 2.2) < 1e-3);

  const bounds = finiteRange(parsed.values);
  assert.equal(bounds.min, 0);
  assert.ok(Math.abs(bounds.max - 3.534) < 1e-3);

  const window = robustRange(parsed.values);
  assert.equal(window.low, 0);
  assert.ok(window.high > 2.9 && window.high <= 3.535);
});

test('readCurvFrames returns every frame of a multi-frame curv file', () => {
  const parsed = readCurvFrames(makeCurv([1, 2, 3, 4, 5, 6], { vertexCount: 3, frames: 2 }), 3);
  assert.equal(parsed.frameCount, 2);
  assert.deepEqual([...extractOverlayFrame(parsed.values, 3, 0)], [1, 2, 3]);
  assert.deepEqual([...extractOverlayFrame(parsed.values, 3, 1)], [4, 5, 6]);
});
