import test from 'node:test';
import assert from 'node:assert/strict';

import {
  inspectOverlayFormat, validateOverlayLength, extractOverlayFrame,
  finiteRange, robustRange, normalizeNiftiScaling, applyNiftiScaling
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

test('validateOverlayLength enforces declared map count and refuses unannounced multiples', () => {
  assert.equal(validateOverlayLength(10242, 10242, 'overlay', 1), 1);
  assert.equal(validateOverlayLength(30726, 10242, 'overlay', 3), 3);
  assert.throws(() => validateOverlayLength(20484, 10242, 'overlay', 1), /different mesh/);
  assert.throws(() => validateOverlayLength(30725, 10242, 'overlay', 3), /different mesh/);
  assert.throws(() => validateOverlayLength(0, 10242, 'overlay', 1), /different mesh/);
});

test('inspectOverlayFormat reads declared map counts from GIfTI, MGH and NIfTI headers', () => {
  const enc = new TextEncoder();
  const multiGii = enc.encode(
    '<GIFTI><DataArray Intent="NIFTI_INTENT_TIME_SERIES" Dimensionality="1" Dim0="10242"></DataArray>' +
    '<DataArray Intent="NIFTI_INTENT_TIME_SERIES" Dimensionality="1" Dim0="10242"></DataArray></GIFTI>'
  );
  assert.deepEqual(inspectOverlayFormat(multiGii, 'lh.func.gii', 10242), { format: 'gifti', frameCount: 2 });

  const doubleGii = enc.encode(
    '<GIFTI><DataArray Intent="NIFTI_INTENT_SHAPE" Dimensionality="1" Dim0="20484"></DataArray></GIFTI>'
  );
  assert.throws(() => inspectOverlayFormat(doubleGii, 'both.shape.gii', 10242), /different mesh/);

  const nodeIdx = enc.encode(
    '<GIFTI><DataArray Intent="NIFTI_INTENT_NODE_INDEX" Dimensionality="1" Dim0="10242"></DataArray></GIFTI>'
  );
  assert.throws(() => inspectOverlayFormat(nodeIdx, 'sparse.func.gii', 10242), /NIFTI_INTENT_NODE_INDEX/);

  // NIfTI-1 decision order: exact spatial match (including factored dims) -> surface;
  // all three spatial dims > 1 -> volume sampling; otherwise -> refuse mismatch.
  const makeNii1Hdr = (d1, d2, d3, d4 = 1) => {
    const buf = new ArrayBuffer(348);
    const v = new DataView(buf);
    v.setInt32(0, 348, true);
    v.setInt16(40, d4 > 1 ? 4 : 3, true);
    v.setInt16(42, d1, true);
    v.setInt16(44, d2, true);
    v.setInt16(46, d3, true);
    v.setInt16(48, d4, true);
    return buf;
  };
  assert.deepEqual(inspectOverlayFormat(makeNii1Hdr(2, 3, 1, 2), 'factored.nii', 6), {
    format: 'nifti1', frameCount: 2
  });
  assert.deepEqual(inspectOverlayFormat(makeNii1Hdr(5, 5, 5, 1), 'vol.nii', 6), {
    format: 'nifti1-volume', frameCount: 1
  });
  assert.throws(() => inspectOverlayFormat(makeNii1Hdr(12, 1, 1, 1), 'other.nii', 6), /different mesh/);
  assert.throws(() => inspectOverlayFormat(makeNii1Hdr(4, 3, 1, 1), 'other2d.nii', 6), /different mesh/);
});

test('normalizeNiftiScaling and applyNiftiScaling treat slope 0 or NaN as no scaling', () => {
  assert.deepEqual(normalizeNiftiScaling(0, 5), { apply: false, slope: 1, inter: 0 });
  assert.deepEqual(normalizeNiftiScaling(Number.NaN, 5), { apply: false, slope: 1, inter: 0 });
  assert.deepEqual(normalizeNiftiScaling(0.5, Number.NaN), { apply: true, slope: 0.5, inter: 0 });
  assert.deepEqual([...applyNiftiScaling([10, 20], 0, 5)], [10, 20]);
  assert.deepEqual([...applyNiftiScaling([10, 20], 0.5, 2)], [7, 12]);
});

test('extractOverlayFrame selects each map cleanly and requires an explicit frameCount', () => {
  const maps = new Float32Array([
    2.9, 3.0, 2.2,
    0.1, 0.2, 0.3,
    -1.0, 0.0, 1.0
  ]);
  assert.deepEqual([...extractOverlayFrame(maps, 3, 0, 3)].map((v) => Number(v.toFixed(2))), [2.9, 3.0, 2.2]);
  assert.deepEqual([...extractOverlayFrame(maps, 3, 1, 3)].map((v) => Number(v.toFixed(2))), [0.1, 0.2, 0.3]);
  assert.deepEqual([...extractOverlayFrame(maps, 3, 2, 3)].map((v) => Number(v.toFixed(2))), [-1.0, 0.0, 1.0]);
  // Out-of-range frame indices clamp safely to the available maps.
  assert.deepEqual([...extractOverlayFrame(maps, 3, 99, 3)].map((v) => Number(v.toFixed(2))), [-1.0, 0.0, 1.0]);
  // Missing or invalid frameCount is refused rather than guessed from length / vertexCount.
  assert.throws(() => extractOverlayFrame(maps, 3, 0), /frameCount/);
  assert.throws(() => extractOverlayFrame(maps, 3, 0, 2), /different mesh/);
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
  assert.deepEqual([...extractOverlayFrame(parsed.values, 3, 0, 2)], [1, 2, 3]);
  assert.deepEqual([...extractOverlayFrame(parsed.values, 3, 1, 2)], [4, 5, 6]);
});
