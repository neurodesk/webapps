import assert from 'node:assert/strict';
import test from 'node:test';
import { applyLabelColormap } from '../src/viewer/labelColormap.js';

test('applyLabelColormap registers a label table with labels and applies it via setVolume', async () => {
  const calls = [];
  const nv = {
    addColormap(name, cmap) {
      calls.push(['addColormap', name, cmap]);
      if (cmap.I) cmap.I.push(999);
      return name[0].toUpperCase() + name.slice(1);
    },
    async setVolume(index, options) {
      calls.push(['setVolume', index, options]);
    },
  };
  const indices = [0, 2, 5];
  const canonical = await applyLabelColormap(nv, 1, {
    R: [0, 255, 0],
    G: [0, 0, 255],
    B: [0, 0, 0],
    I: indices,
  }, 'myLabels');

  assert.equal(canonical, 'MyLabels');
  assert.deepEqual(indices, [0, 2, 5], 'caller I array must not be mutated');
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'addColormap');
  assert.equal(calls[0][1], 'myLabels');
  assert.deepEqual(calls[0][2].labels, ['0', '2', '5']);
  assert.deepEqual(calls[1], ['setVolume', 1, { colormap: 'MyLabels' }]);
});

test('applyLabelColormap preserves explicit labels, scopes default names per viewer and passes string names straight to setVolume', async () => {
  const callsA = [];
  const callsB = [];
  const makeNv = (calls) => ({
    addColormap(name, cmap) {
      calls.push(['addColormap', name, cmap]);
      return name;
    },
    async setVolume(index, options) {
      calls.push(['setVolume', index, options]);
    },
  });
  const nvA = makeNv(callsA);
  const nvB = makeNv(callsB);
  const table = { R: [0, 10], G: [0, 20], B: [0, 30], labels: ['BG', 'ROI'] };
  await applyLabelColormap(nvA, 1, table);
  await applyLabelColormap(nvB, 1, table);
  assert.deepEqual(callsA[0][2].labels, ['BG', 'ROI']);
  assert.notEqual(callsA[0][1], callsB[0][1], 'distinct viewers must not collide on default colormap names');
  await applyLabelColormap(nvA, 2, 'freesurfer');
  assert.deepEqual(callsA[2], ['setVolume', 2, { colormap: 'freesurfer' }]);
});
