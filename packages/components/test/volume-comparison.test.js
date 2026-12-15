import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createVolumeComparison } from '../src/ui/volumeComparison.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(loadVolumes) {
  const { window } = new JSDOM('<main><div id="wrapper"><canvas></canvas></div></main>');
  const { document } = window;
  const errors = [];
  const targets = [];
  const released = [];
  const viewer = {
    sliceType: 'axial',
    broadcastTo(target) { this.target = target; },
    drawScene() { targets.push(this.target); },
  };
  const second = {
    // The renderer can replace its canvas during graphics backend fallback.
    async attachToCanvas(canvas) { canvas.replaceWith(canvas.cloneNode()); },
    loadVolumes,
    broadcastTo(target) { this.target = target; },
    async removeAllVolumes() { released.push(true); },
  };
  const control = createVolumeComparison({
    viewer, canvas: document.querySelector('canvas'), createViewer: () => second, onError: error => errors.push(error),
  });
  function choose(value) {
    const mode = document.querySelector('select');
    mode.value = value;
    mode.dispatchEvent(new window.Event('change'));
  }
  return { control, document, window, choose, viewer, second, errors, targets, released };
}

test('side by side and swipe share a linked preview and hide the live canvas on exit', async () => {
  const loads = [];
  const { control, document, window, choose, viewer, second, released } = setup(async volumes => loads.push(volumes));
  const input = new File(['input'], 'input.nii');
  control.setOriginal(input);
  assert.equal(loads.length, 0);
  choose('split');
  await settle();
  assert.equal(second.target, viewer);
  assert.equal(viewer.target, second);
  assert.equal(second.sliceType, 'axial');
  assert.equal(loads[0][0].url, input);
  choose('swipe');
  assert.equal(loads.length, 1);
  const slider = document.querySelector('input');
  slider.value = '35';
  slider.dispatchEvent(new window.Event('input'));
  assert.equal(document.querySelector('#wrapper').style.getPropertyValue('--nd-compare-width'), '35%');
  control.setOriginal(null);
  await settle();
  assert.ok(document.querySelector('.nd-comparison-original').parentElement.hidden);
  assert.equal(viewer.target, undefined);
  assert.equal(second.target, undefined);
  assert.equal(released.length, 1);
  window.close();
});

test('a late reference load cannot reconnect a previous pair or replace the new result', async () => {
  let finish;
  const { control, choose, viewer, targets, released, window } = setup(() => new Promise(resolve => { finish = resolve; }));
  control.setOriginal(new File([], 'first.nii'));
  choose('split');
  await settle();
  control.setOriginal(new File([], 'second.nii'));
  finish();
  await settle();
  assert.equal(viewer.target, undefined);
  assert.equal(targets.length, 0);
  assert.equal(released.length, 1);
  window.close();
});

test('a comparison error restores the single viewer and permits retry', async () => {
  let attempts = 0;
  const { control, document, choose, viewer, second, errors, window } = setup(async () => {
    if (++attempts === 1) throw new Error('Could not open original');
  });
  control.setOriginal(new File([], 'input.nii'));
  choose('split');
  await settle();
  assert.equal(errors[0].message, 'Could not open original');
  assert.equal(document.querySelector('select').value, 'single');
  assert.equal(document.querySelector('select').disabled, false);
  choose('swipe');
  await settle();
  assert.equal(viewer.target, second);
  window.close();
});

test('a failed canvas attachment is destroyed before retrying with a fresh canvas', async () => {
  const { control, document, choose, viewer, second, errors, window } = setup(async () => {});
  const original = document.querySelector('.nd-comparison-original');
  let destroyed = false;
  second.destroy = () => { destroyed = true; };
  second.attachToCanvas = async canvas => {
    if (canvas === original) throw new Error('Graphics initialization failed');
  };
  control.setOriginal(new File([], 'input.nii'));
  choose('split');
  await settle();
  assert.ok(destroyed);
  assert.equal(errors.length, 1);
  assert.notEqual(document.querySelector('.nd-comparison-original'), original);
  choose('split');
  await settle();
  assert.equal(viewer.target, second);
  window.close();
});
