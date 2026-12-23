import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampWindow,
  computeSliderDomain,
  createNiivueContrastAdapter,
  formatIntensity,
  intensityStep,
  isAdjustableVolume,
  isIntegerVolume,
  isNiivue1,
  minMaxToWindowLevel,
  windowLevelToMinMax,
} from '../src/viewer/contrast.js';
import { computeAutoWindow, sampleOrderStats, sampleOrderStatsAsync } from '../src/volume/autoWindow.js';

function createFakeNiivue1(volumes = [], { delayWrite = false } = {}) {
  const listeners = new Map();
  const calls = [];
  const gates = [];
  const nv = {
    volumes: [...volumes],
    createExtensionContext() {
      const own = [];
      return {
        on(name, fn) {
          if (!listeners.has(name)) listeners.set(name, new Set());
          listeners.get(name).add(fn);
          own.push([name, fn]);
        },
        dispose() {
          for (const [name, fn] of own.splice(0)) listeners.get(name)?.delete(fn);
        },
      };
    },
    async setVolume(index, options) {
      calls.push([index, { ...options }]);
      if (delayWrite) {
        await new Promise((resolve) => gates.push(resolve));
      }
      const vol = nv.volumes[index];
      if (!vol) return;
      if (options.calMin !== undefined) vol.calMin = options.calMin;
      if (options.calMax !== undefined) vol.calMax = options.calMax;
      if (options.calMinNeg !== undefined) vol.calMinNeg = options.calMinNeg;
      if (options.calMaxNeg !== undefined) vol.calMaxNeg = options.calMaxNeg;
      nv.emit('volumeUpdated', { volumeIndex: index, volume: vol, changes: options });
    },
    flushGate() {
      gates.shift()?.();
    },
    emit(name, detail = {}) {
      for (const fn of [...(listeners.get(name) || [])]) fn({ detail });
    },
    listenerCount(name) {
      return listeners.get(name)?.size || 0;
    },
    calls,
  };
  return nv;
}

function createFakeNiivue0(volumes = []) {
  const calls = [];
  const nv = {
    volumes: [...volumes],
    // NiiVue 0.x HAS setVolume(volume, toIndex) for reordering; isNiivue1 must NOT confuse this with 1.0!
    setVolume(volume, toIndex = 0) {
      calls.push(['reorder', volume, toIndex]);
    },
    updateGLVolume() {
      calls.push(['updateGLVolume']);
    },
    drawScene() {
      calls.push(['drawScene']);
    },
    addVolume(vol) {
      nv.volumes.push(vol);
    },
    removeVolume(vol) {
      const idx = nv.volumes.indexOf(vol);
      if (idx >= 0) nv.volumes.splice(idx, 1);
    },
    onImageLoaded: null,
    onIntensityChange: null,
    calls,
  };
  return nv;
}

test('isNiivue1 safely distinguishes NiiVue 1.0 from NiiVue 0.x even when 0.x defines setVolume', () => {
  const nv1 = createFakeNiivue1();
  const nv0 = createFakeNiivue0();
  assert.equal(isNiivue1(nv1), true);
  assert.equal(isNiivue1(nv0), false);
  assert.equal(isNiivue1(null), false);
});

test('minMaxToWindowLevel and windowLevelToMinMax round-trip across signed and sub-unit scales', () => {
  for (const [min, max] of [[-0.15, 0.15], [0, 1], [-1000, 3000], [100, 65000]]) {
    const { width, level } = minMaxToWindowLevel(min, max);
    const back = windowLevelToMinMax(width, level);
    assert.ok(Math.abs(back.min - min) < 1e-12);
    assert.ok(Math.abs(back.max - max) < 1e-12);
  }
});

test('computeSliderDomain guards against extreme outliers, constant volumes, and NaN', () => {
  const mri = computeSliderDomain({ min: 50, max: 900, robustMin: 20, robustMax: 950, fullMin: 0, fullMax: 1200 });
  assert.deepEqual([mri.low, mri.high, mri.constant], [0, 1200, false]);

  const fluo = computeSliderDomain({ min: 100, max: 2100, robustMin: 100, robustMax: 2100, fullMin: 0, fullMax: 65535 });
  assert.equal(fluo.low, 0);
  assert.equal(fluo.high, 3100);
  assert.equal(fluo.constant, false);

  // Outlier-spanning header/reset window [0, 65535] must NOT flatten the slider by default
  const onOpenOrReset = computeSliderDomain({ min: 0, max: 65535, robustMin: 100, robustMax: 2100, fullMin: 0, fullMax: 65535 });
  assert.equal(onOpenOrReset.low, 0);
  assert.equal(onOpenOrReset.high, 3100);

  // Explicit typed value expansion passes includeCurrent: true
  const expanded = computeSliderDomain({ min: 100, max: 12000, robustMin: 100, robustMax: 2100, fullMin: 0, fullMax: 65535, includeCurrent: true });
  assert.equal(expanded.high, 12000);

  const constant = computeSliderDomain({ min: 5, max: 5, robustMin: 5, robustMax: 5, fullMin: 5, fullMax: 5 });
  assert.equal(constant.constant, true);
  assert.equal(constant.span, 1);

  const nanSafe = computeSliderDomain({ min: NaN, max: Infinity, robustMin: 0, robustMax: 10, fullMin: NaN, fullMax: NaN });
  assert.deepEqual([nanSafe.low, nanSafe.high, nanSafe.constant], [0, 10, false]);
});

test('formatIntensity and intensityStep adapt across QSM, FA, MRI, CT, and uint16 ranges', () => {
  assert.equal(formatIntensity(-0.15, 0.3), '-0.15');
  assert.equal(formatIntensity(-0, 1), '0');
  assert.equal(formatIntensity(-1e-7, 0.003), '0');
  assert.equal(formatIntensity(-1e-7, 1), '0');
  assert.equal(formatIntensity(-0.1, 10000), '0');
  assert.equal(formatIntensity(0.25678, 1), '0.257');
  assert.equal(formatIntensity(1234.4, 4000), '1234');
  assert.equal(formatIntensity(123.4, 100), '123.4');
  assert.equal(formatIntensity(1234, 4000, { integer: true }), '1234');
  assert.equal(formatIntensity(2.5e-5, 5e-5), '2.5e-5');
  assert.equal(formatIntensity(2.5e6, 5e6), '2.5e+6');
  assert.equal(formatIntensity(NaN, 1), '');

  assert.equal(intensityStep(0.3), 0.002);
  assert.equal(intensityStep(1), 0.005);
  assert.equal(intensityStep(4000, { integer: true }), 20);
  assert.equal(intensityStep(10, { integer: true }), 1);
  assert.equal(clampWindow(10, 10, 100).max > 10, true);
});

test('isAdjustableVolume excludes label maps, RGB/RGBA, and DEC vector volumes', () => {
  assert.equal(isAdjustableVolume({ name: 'T1.nii.gz', colormap: 'gray', hdr: { datatypeCode: 16 } }), true);
  assert.equal(isAdjustableVolume({ name: 'seg.nii.gz', colormapLabel: { R: [0, 255] } }), false);
  assert.equal(isAdjustableVolume({ name: 'seg.nii.gz', colormap: 'labels' }), false);
  assert.equal(isAdjustableVolume({ name: 'seg.nii.gz', colormap: 'random', hdr: { intent_code: 1002, datatypeCode: 2 } }), false);
  assert.equal(isAdjustableVolume({ name: 'he.nii', hdr: { datatypeCode: 2304 } }), false);
  assert.equal(isAdjustableVolume({ name: 'rgb.nii', hdr: { datatypeCode: 128 } }), false);
  assert.equal(isAdjustableVolume({ name: 'v1.nii', v1: new Float32Array(3) }), false);
  assert.equal(isIntegerVolume({ hdr: { datatypeCode: 512, scl_slope: 1, scl_inter: 0 } }), true);
  assert.equal(isIntegerVolume({ hdr: { datatypeCode: 512, scl_slope: 0.01, scl_inter: 0 } }), false);
  assert.equal(isIntegerVolume({ hdr: { datatypeCode: 16 } }), false);
});

test('adapter samples calibrated voxel percentiles when header cal_min/cal_max masks a hot-pixel outlier', async () => {
  const img = new Float32Array(1024);
  for (let i = 0; i < 1023; i++) img[i] = 100 + (i % 100);
  img[1023] = 65535;
  // Simulate NiiVue trusting header cal_min=0, cal_max=65535 as robustMin/robustMax
  const vol = {
    name: 'image.nii',
    img,
    calMin: 0,
    calMax: 65535,
    robustMin: 0,
    robustMax: 65535,
    globalMin: 0,
    globalMax: 65535,
    hdr: { datatypeCode: 16, scl_slope: 1, scl_inter: 0 },
  };
  const nv = createFakeNiivue1([vol]);
  const adapter = createNiivueContrastAdapter(nv);
  const [target] = adapter.getTargets();

  // Header window preserved for Reset
  assert.equal(target.initialMin, 0);
  assert.equal(target.initialMax, 65535);

  // Auto excludes the 65535 hot pixel
  const auto = adapter.autoRange(target.id);
  assert.ok(auto.min >= 95 && auto.min <= 110, `expected auto.min ~102, got ${auto.min}`);
  assert.ok(auto.max >= 190 && auto.max <= 220, `expected auto.max ~197, got ${auto.max}`);

  // After applying Auto, slider domain zooms tightly around the real signal instead of [0, 65535]
  const domain = computeSliderDomain({ ...target, min: auto.min, max: auto.max });
  assert.ok(domain.high < 1000, `expected outlier-safe slider domain high < 1000, got ${domain.high}`);

  // Reset restores header window
  await adapter.reset(target.id);
  assert.equal(vol.calMin, 0);
  assert.equal(vol.calMax, 65535);
});

test('NiiVue 1.0 adapter drops intermediate rapid writes to a slow renderer and defers volumeRemoved', async () => {
  const base = { name: 'T1.nii.gz', calMin: 10, calMax: 900, robustMin: 20, robustMax: 850, globalMin: 0, globalMax: 1000, hdr: { datatypeCode: 16 } };
  const nv = createFakeNiivue1([base], { delayWrite: true });
  const adapter = createNiivueContrastAdapter(nv);
  const changes = [];
  const unsub = adapter.subscribe((hint) => changes.push(hint));
  const [target] = adapter.getTargets();

  // Queue three writes while the first is still in flight; middle write must be coalesced away.
  const p1 = adapter.setWindow(target.id, { min: 50, max: 500 });
  const p2 = adapter.setWindow(target.id, { min: 75, max: 550 });
  const p3 = adapter.setWindow(target.id, { min: 100, max: 600 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  nv.flushGate();
  await new Promise((resolve) => setTimeout(resolve, 0));
  nv.flushGate();
  await Promise.all([p1, p2, p3]);

  assert.equal(nv.calls.length, 2, 'middle superseded write must be dropped');
  assert.deepEqual(nv.calls[0][1], { calMin: 50, calMax: 500 });
  assert.deepEqual(nv.calls[1][1], { calMin: 100, calMax: 600 });
  assert.equal(base.calMin, 100);
  assert.equal(base.calMax, 600);

  // volumeRemoved fires before nv.volumes mutates; microtask sees updated list
  const beforeCount = changes.length;
  nv.emit('volumeRemoved', { volumeIndex: 0 });
  nv.volumes.splice(0, 1);
  await Promise.resolve();
  assert.equal(changes.length, beforeCount + 1);
  assert.equal(adapter.getTargets().length, 0);

  unsub();
  assert.equal(nv.listenerCount('volumeUpdated'), 0);
});

test('signed diverging overlays use non-zero Auto threshold and preserve asymmetric negative bounds on Reset', async () => {
  const symmetric = {
    name: 'zstat.nii.gz',
    colormap: 'warm',
    colormapNegative: 'winter',
    calMin: 0.5,
    calMax: 5,
    calMinNeg: -5,
    calMaxNeg: -0.5,
    robustMin: -4,
    robustMax: 6,
    globalMin: -8,
    globalMax: 8,
  };
  const asymmetric = {
    name: 'asym.nii.gz',
    colormap: 'warm',
    colormapNegative: 'winter',
    calMin: 0.05,
    calMax: 0.5,
    calMinNeg: -0.9,
    calMaxNeg: -0.2,
    robustMin: -0.9,
    robustMax: 0.5,
    globalMin: -1,
    globalMax: 1,
  };
  const nv = createFakeNiivue1([symmetric, asymmetric]);
  const adapter = createNiivueContrastAdapter(nv);
  const [symTarget, asymTarget] = adapter.getTargets();

  // Signed Auto threshold is 10% of peak, NOT 0
  const auto = adapter.autoRange(symTarget.id);
  assert.deepEqual(auto, { min: 0.6, max: 6 });

  // Symmetric overlay mirrors negative bounds on write
  await adapter.setWindow(symTarget.id, { min: 1, max: 4 });
  assert.equal(symmetric.calMinNeg, -4);
  assert.equal(symmetric.calMaxNeg, -1);

  // Asymmetric overlay does NOT clobber its asymmetric negative bounds and Reset restores exact initial bounds
  await adapter.setWindow(asymTarget.id, { min: 0.1, max: 0.4 });
  assert.equal(asymmetric.calMinNeg, -0.9);
  assert.equal(asymmetric.calMaxNeg, -0.2);
  await adapter.reset(asymTarget.id);
  assert.equal(asymmetric.calMin, 0.05);
  assert.equal(asymmetric.calMax, 0.5);
  assert.equal(asymmetric.calMinNeg, -0.9);
  assert.equal(asymmetric.calMaxNeg, -0.2);
});

test('duplicate filenames in one panel get distinct stable IDs and write independently', async () => {
  const first = { id: 'same.nii', name: 'same.nii', calMin: 0, calMax: 100, robustMin: 0, robustMax: 100, globalMin: 0, globalMax: 100 };
  const second = { id: 'same.nii', name: 'same.nii', calMin: 10, calMax: 200, robustMin: 10, robustMax: 200, globalMin: 0, globalMax: 200 };
  const nv = createFakeNiivue1([first, second]);
  const adapter = createNiivueContrastAdapter(nv);
  const targets = adapter.getTargets();

  assert.equal(targets.length, 2);
  assert.notEqual(targets[0].id, targets[1].id, 'distinct volumes with identical id/name must not collide');
  await adapter.setWindow(targets[1].id, { min: 25, max: 175 });
  assert.equal(first.calMin, 0);
  assert.equal(second.calMin, 25);
  assert.equal(second.calMax, 175);
});

test('NiiVue 0.x adapter writes cal_min/cal_max, chains callbacks, and restores them on unsubscribe', async () => {
  const vol = { name: 'brain.nii.gz', cal_min: 5, cal_max: 250, robust_min: 10, robust_max: 240, global_min: 0, global_max: 300 };
  const nv = createFakeNiivue0([vol]);
  const appHookCalls = [];
  const originalLoaded = (v) => appHookCalls.push(v.name);
  nv.onImageLoaded = originalLoaded;

  const adapter = createNiivueContrastAdapter(nv);
  let notifications = 0;
  let secondNotifications = 0;
  const unsub = adapter.subscribe(() => { notifications++; });
  const unsub2 = adapter.subscribe(() => { secondNotifications++; });

  const [target] = adapter.getTargets();
  assert.equal(target.label, 'brain.nii.gz');
  await adapter.setWindow(target.id, { min: 20, max: 200 });
  await Promise.resolve();
  assert.equal(vol.cal_min, 20);
  assert.equal(vol.cal_max, 200);
  assert.ok(nv.calls.some(([name]) => name === 'updateGLVolume'));
  assert.ok(!nv.calls.some(([name]) => name === 'reorder'), '0.x setVolume must never be called');
  assert.equal(notifications, 1, '0.x setWindow must notify subscribers');
  assert.equal(secondNotifications, 1, '0.x setWindow must notify second subscriber');

  await adapter.reset(target.id);
  await Promise.resolve();
  assert.equal(vol.cal_min, 5);
  assert.equal(vol.cal_max, 250);
  assert.equal(secondNotifications, 2, '0.x reset must notify all subscribers');

  nv.onImageLoaded(vol);
  await Promise.resolve();
  assert.deepEqual(appHookCalls, ['brain.nii.gz']);
  assert.equal(notifications, 3);

  nv.removeVolume(vol);
  await Promise.resolve();
  assert.equal(adapter.getTargets().length, 0);
  assert.equal(notifications, 4);

  unsub();
  unsub2();
  assert.equal(nv.onImageLoaded, originalLoaded);
});

test('multi-panel adapter exposes named targets and tracks panel focus clicks', async () => {
  const canvasListeners = new Map();
  const makePanel = (id, vol) => {
    const nv = createFakeNiivue1(vol ? [vol] : []);
    nv.canvas = {
      addEventListener(type, fn) { canvasListeners.set(id, fn); },
      removeEventListener(type, fn) { if (canvasListeners.get(id) === fn) canvasListeners.delete(id); },
    };
    return nv;
  };
  const fixedNv = makePanel('fixed', { name: 'fixed.nii', calMin: 0, calMax: 100, robustMin: 0, robustMax: 100, globalMin: 0, globalMax: 100 });
  const movingNv = makePanel('moving', { name: 'moving.nii', calMin: 0, calMax: 500, robustMin: 0, robustMax: 500, globalMin: 0, globalMax: 500 });
  const reslicedNv = makePanel('resliced', null);

  const adapter = createNiivueContrastAdapter([
    { id: 'fixed', label: 'Fixed', nv: fixedNv },
    { id: 'moving', label: 'Moving', nv: movingNv },
    { id: 'resliced', label: 'Resliced', nv: reslicedNv },
  ]);
  const hints = [];
  const unsub = adapter.subscribe((hint) => hints.push(hint));

  const targets = adapter.getTargets();
  assert.deepEqual(targets.map((t) => t.label), ['Fixed', 'Moving']);

  canvasListeners.get('moving')();
  await Promise.resolve();
  assert.equal(hints.at(-1)?.activeTargetId, targets[1].id);

  unsub();
  assert.equal(canvasListeners.size, 0);
});

test('computeAutoWindow skips NaN/Infinity, handles constant data, and stays accurate under extreme float outliers', () => {
  const data = new Float32Array([NaN, Infinity, -Infinity, 0, 10, 20, 30, 40, 50, 100]);
  const win = computeAutoWindow(data, { lowPct: 0.02, highPct: 0.98 });
  assert.equal(win.min, 0);
  assert.equal(win.max, 100);
  assert.ok(Number.isFinite(win.low) && Number.isFinite(win.high) && win.high > win.low);

  // 1023 voxels in [-0.1, 0.1] + 1 extreme 1e6 outlier would collapse a linear histogram into bin 0
  const extreme = new Float32Array(1024);
  for (let i = 0; i < 1023; i++) extreme[i] = -0.1 + (0.2 * i) / 1022;
  extreme[1023] = 1e6;
  const exWin = computeAutoWindow(extreme, { lowPct: 0.02, highPct: 0.98 });
  assert.ok(exWin.low >= -0.1 && exWin.low <= -0.09, `expected low ~ -0.096, got ${exWin.low}`);
  assert.ok(exWin.high >= 0.09 && exWin.high <= 0.1, `expected high ~ 0.096, got ${exWin.high}`);

  // Narrow integer-like band [100..109] + 65535 hot pixel must not inflate high past 109
  const narrow = new Float32Array(1024);
  for (let i = 0; i < 1023; i++) narrow[i] = 100 + (i % 10);
  narrow[1023] = 65535;
  const narrowWin = computeAutoWindow(narrow, { lowPct: 0.02, highPct: 0.98 });
  assert.ok(narrowWin.low >= 100 && narrowWin.low <= 101, `expected low ~ 100, got ${narrowWin.low}`);
  assert.ok(narrowWin.high >= 108 && narrowWin.high <= 109, `expected high ~ 109, got ${narrowWin.high}`);

  // Sparse foreground (>98% zeros + 100 foreground values 100..199 + 1 hot pixel 1e7) must not fall back to 1e7
  const sparseFg = new Float32Array(10000);
  for (let i = 0; i < 100; i++) sparseFg[9899 + i] = 100 + i;
  sparseFg[9999] = 1e7;
  const sparseFgWin = computeAutoWindow(sparseFg, { lowPct: 0.02, highPct: 0.98 });
  assert.equal(sparseFgWin.low, 0);
  assert.ok(sparseFgWin.high >= 190 && sparseFgWin.high <= 199, `sparse foreground high ~198, got ${sparseFgWin.high}`);

  // Sign-symmetric sparse negative foreground (9979 zeros + 20 values -100..-119 + 1 at -1e7) must exclude -1e7
  const sparseNeg = new Float32Array(10000);
  const sparsePos = new Float32Array(10000);
  for (let i = 0; i < 20; i++) {
    sparseNeg[9979 + i] = -(100 + i);
    sparsePos[9979 + i] = 100 + i;
  }
  sparseNeg[9999] = -1e7;
  sparsePos[9999] = 1e7;
  const negWin = computeAutoWindow(sparseNeg, { lowPct: 0.02, highPct: 0.98 });
  const posWin = computeAutoWindow(sparsePos, { lowPct: 0.02, highPct: 0.98 });
  assert.deepEqual([negWin.low, negWin.high], [-119, 0]);
  assert.deepEqual([posWin.low, posWin.high], [0, 119]);

  const allNan = computeAutoWindow(new Float32Array([NaN, Infinity]));
  assert.deepEqual(allNan, { low: 0, high: 1, min: 0, max: 1 });
});

test('setWindow preserves exact untouched endpoint on outlier volumes and Reset restores partial negative bounds', async () => {
  const img = new Float32Array(1024);
  for (let i = 0; i < 1023; i++) img[i] = 100 + (i % 100);
  img[1023] = 65535;
  const vol = {
    name: 'outlier-float.nii',
    img,
    calMin: 195.875,
    calMax: 195.87546,
    robustMin: 0,
    robustMax: 65535,
    globalMin: 0,
    globalMax: 65535,
    hdr: { datatypeCode: 16 },
  };
  const partialNeg = {
    name: 'partial-neg.nii',
    colormap: 'warm',
    colormapNegative: 'winter',
    calMin: 1,
    calMax: 10,
    calMinNeg: -15,
    calMaxNeg: NaN,
    robustMin: -15,
    robustMax: 10,
    globalMin: -20,
    globalMax: 20,
  };
  const nv = createFakeNiivue1([vol, partialNeg]);
  const adapter = createNiivueContrastAdapter(nv);
  const [outlierTarget, partialTarget] = adapter.getTargets();

  // Editing min slightly below max (gap 0.00046 < 65535 * 1e-6) must NOT shift max
  await adapter.setWindow(outlierTarget.id, { min: 195.875, max: 195.87546 });
  assert.equal(vol.calMin, 195.875);
  assert.equal(vol.calMax, 195.87546);

  // Partial negative bounds (-15, NaN) must be preserved on write and restored on Reset
  await adapter.setWindow(partialTarget.id, { min: 2, max: 8 });
  assert.equal(partialNeg.calMinNeg, -15);
  assert.ok(Number.isNaN(partialNeg.calMaxNeg));
  await adapter.reset(partialTarget.id);
  assert.equal(partialNeg.calMin, 1);
  assert.equal(partialNeg.calMax, 10);
  assert.equal(partialNeg.calMinNeg, -15);
  assert.ok(Number.isNaN(partialNeg.calMaxNeg));
});

test('computeAutoWindow avoids 256-stride grid aliasing on 176x256x256 and 256^3 volumes and finds sparse finite values', () => {
  // 176x256x256 sagittal MPRAGE matrix: x=0 column is 0 (background), interior 100..999, 1 hot pixel 65535
  const nSag = 176 * 256 * 256;
  const sag = new Uint16Array(nSag);
  for (let i = 0; i < nSag; i++) sag[i] = (i % 176 === 0) ? 0 : (100 + (i % 900));
  sag[nSag - 1] = 65535;
  const sagWin = computeAutoWindow(sag, { lowPct: 0.02, highPct: 0.98 });
  assert.ok(sagWin.low >= 100 && sagWin.low <= 130, `176x256x256 low ~113, got ${sagWin.low}`);
  assert.ok(sagWin.high >= 960 && sagWin.high <= 999, `176x256x256 high ~982, got ${sagWin.high}`);

  const nv = createFakeNiivue1([{
    name: 'mprage.nii.gz',
    img: sag,
    calMin: 0,
    calMax: 65535,
    robustMin: 0,
    robustMax: 65535,
    globalMin: 0,
    globalMax: 65535,
    hdr: { datatypeCode: 512, scl_slope: 1, scl_inter: 0 },
  }]);
  const adapter = createNiivueContrastAdapter(nv);
  const [target] = adapter.getTargets();
  const auto = adapter.autoRange(target.id);
  assert.ok(auto.max < 1000, `176x256x256 Auto must exclude hot pixel, got ${JSON.stringify(auto)}`);
  const domain = computeSliderDomain(target);
  assert.ok(domain.high < 2000, `176x256x256 slider domain must stay robust, got ${JSON.stringify(domain)}`);

  // 256^3 cube: x=0 column is 0, rest 100..199, 1 hot pixel 65535
  const nCube = 256 * 256 * 256;
  const cube = new Uint16Array(nCube);
  for (let i = 0; i < nCube; i++) cube[i] = (i % 256 === 0) ? 0 : (100 + (i % 100));
  cube[nCube - 1] = 65535;
  const cubeWin = computeAutoWindow(cube, { lowPct: 0.02, highPct: 0.98 });
  assert.ok(cubeWin.low >= 95 && cubeWin.low <= 110, `256^3 low ~101, got ${cubeWin.low}`);
  assert.ok(cubeWin.high >= 190 && cubeWin.high <= 200, `256^3 high ~198, got ${cubeWin.high}`);

  // Sparse finite values between stride positions in a mostly-NaN buffer must never return undefined
  const sparse = new Float32Array(256 * 256 * 4);
  sparse.fill(NaN);
  sparse[1] = 10;
  sparse[3] = 20;
  sparse[5] = 30;
  sparse[7] = 40;
  const sparseWin = computeAutoWindow(sparse, { lowPct: 0.02, highPct: 0.98 });
  assert.ok(Number.isFinite(sparseWin.low) && Number.isFinite(sparseWin.high), `sparse finite must be finite: ${JSON.stringify(sparseWin)}`);
  assert.ok(sparseWin.low >= 10 && sparseWin.high <= 40 && sparseWin.high > sparseWin.low);
});

test('4D volumes sample per-frame statistics including limitFrames4D, 5D, and NiiVue 0.x onFrameChange', async () => {
  const frameLen = 256;
  const img = new Float32Array(frameLen * 2);
  for (let i = 0; i < frameLen; i++) {
    img[i] = (i / (frameLen - 1)) * 100;
    img[frameLen + i] = 1000 + (i / (frameLen - 1)) * 1000;
  }
  const vol4d = {
    name: 'bold4d.nii.gz',
    img,
    dims: [4, 16, 16, 1, 2],
    frame4D: 0,
    calMin: 0,
    calMax: 100,
    globalMin: 0,
    globalMax: 2000,
    hdr: { datatypeCode: 16 },
  };
  // Partially loaded 4D volume (20-frame header, 3 frames loaded via limitFrames4D)
  const limitedImg = new Float32Array(12);
  for (let f = 0; f < 3; f++) {
    for (let v = 0; v < 4; v++) limitedImg[f * 4 + v] = f * 1000 + v * 10;
  }
  const volLimited = {
    name: 'limited4d.nii.gz',
    img: limitedImg,
    dims: [4, 2, 2, 1, 20],
    nFrame4D: 3,
    frame4D: 1,
    calMin: 0,
    calMax: 3000,
    hdr: { datatypeCode: 16 },
  };
  // 5D volume (dims[4]=2, dims[5]=3 -> 6 frames loaded, selecting frame 3)
  const img5d = new Float32Array(24);
  for (let f = 0; f < 6; f++) {
    for (let v = 0; v < 4; v++) img5d[f * 4 + v] = f * 1000 + v * 10;
  }
  const vol5d = {
    name: 'vol5d.nii.gz',
    img: img5d,
    dims: [5, 2, 2, 1, 2, 3],
    frame4D: 3,
    calMin: 0,
    calMax: 6000,
    hdr: { datatypeCode: 16 },
  };

  const nv = createFakeNiivue1([vol4d, volLimited, vol5d]);
  const adapter = createNiivueContrastAdapter(nv);
  const hints = [];
  const unsub = adapter.subscribe((hint) => hints.push(hint));
  const [t0, tLimited, t5d] = adapter.getTargets();

  const auto0 = adapter.autoRange(t0.id);
  assert.ok(auto0.min >= 0 && auto0.min <= 5 && auto0.max >= 95 && auto0.max <= 100, `frame 0 auto: ${JSON.stringify(auto0)}`);

  vol4d.frame4D = 1;
  nv.emit('frameChange', { volumeIndex: 0, frame: 1 });
  await Promise.resolve();
  assert.equal(hints.at(-1)?.recalculateDomain, true);

  // NiiVue 1.0 setVolume(index, { frame4D }) emits volumeUpdated with changes.frame4D -> must also recalculateDomain
  hints.length = 0;
  vol4d.frame4D = 0;
  nv.emit('volumeUpdated', { volumeIndex: 0, volume: vol4d, changes: { frame4D: 0 } });
  await Promise.resolve();
  assert.equal(hints.at(-1)?.recalculateDomain, true, 'volumeUpdated with frame4D change must recalculate domain');

  // Even if getTargets() runs between a frame4D mutation and an unannotated volumeUpdated, domain must still recalculate
  hints.length = 0;
  vol4d.frame4D = 1;
  adapter.getTargets();
  nv.emit('volumeUpdated', { volumeIndex: 0, volume: vol4d });
  await Promise.resolve();
  assert.equal(hints.at(-1)?.recalculateDomain, true, 'getTargets() must not swallow unannotated frame4D change');

  const auto1 = adapter.autoRange(t0.id);
  assert.ok(auto1.min >= 1000 && auto1.min <= 1050 && auto1.max >= 1950 && auto1.max <= 2000, `frame 1 auto: ${JSON.stringify(auto1)}`);

  const autoLimited = adapter.autoRange(tLimited.id);
  assert.ok(autoLimited.min >= 1000 && autoLimited.max <= 1030, `limitFrames4D frame 1: ${JSON.stringify(autoLimited)}`);

  const auto5d = adapter.autoRange(t5d.id);
  assert.ok(auto5d.min >= 3000 && auto5d.max <= 3030, `5D frame 3: ${JSON.stringify(auto5d)}`);
  unsub();

  // Legacy NiiVue 0.x onFrameChange chains, notifies with recalculateDomain, and restores regardless of unsubscribe order
  const nv0 = createFakeNiivue0([vol4d]);
  const legacyCalls = [];
  const origFrameChange = (vol, idx) => legacyCalls.push([vol.name, idx]);
  nv0.onFrameChange = origFrameChange;
  const legacyAdapter = createNiivueContrastAdapter(nv0);
  const legacyHintsA = [];
  const legacyHintsB = [];
  const unsubA = legacyAdapter.subscribe((hint) => legacyHintsA.push(hint));
  const unsubB = legacyAdapter.subscribe((hint) => legacyHintsB.push(hint));
  nv0.onFrameChange(vol4d, 1);
  await Promise.resolve();
  assert.deepEqual(legacyCalls, [['bold4d.nii.gz', 1]]);
  assert.equal(legacyHintsA.at(-1)?.recalculateDomain, true);
  assert.equal(legacyHintsB.at(-1)?.recalculateDomain, true);
  // FIFO unsubscribe (first then second) must still restore original callback cleanly
  unsubA();
  assert.notEqual(nv0.onFrameChange, origFrameChange, 'callback stays wrapped while second subscriber is active');
  unsubB();
  assert.equal(nv0.onFrameChange, origFrameChange, 'original callback must restore after last subscriber leaves');
});

test('lazy viewer getter binds new viewers, disposes swapped viewers, and defers voxel sampling when sample=false', async () => {
  let currentNv = null;
  const adapter = createNiivueContrastAdapter(() => currentNv);
  let notifications = 0;
  const unsub = adapter.subscribe(() => { notifications++; });
  assert.equal(adapter.getTargets().length, 0);

  // Assign viewer after subscription, sync via getTargets(), then load a volume
  const nvA = createFakeNiivue1([]);
  currentNv = nvA;
  assert.equal(adapter.getTargets().length, 0);
  const img = new Float32Array(1024);
  for (let i = 0; i < 1023; i++) img[i] = 100 + (i % 100);
  img[1023] = 65535;
  const vol = { name: 'late.nii.gz', img, calMin: 0, calMax: 65535, robustMin: 0, robustMax: 65535, globalMin: 0, globalMax: 65535, hdr: { datatypeCode: 16 } };
  nvA.volumes.push(vol);
  nvA.emit('volumeLoaded', { volumeIndex: 0 });
  await Promise.resolve();
  assert.equal(notifications, 1, 'lazy viewer events must bind once getter returns viewer');

  // With sample: false (row closed), expensive voxel sampling is deferred
  const [unsampled] = adapter.getTargets({ sample: false });
  assert.equal(unsampled.robustMax, 65535, 'unsampled read skips voxel scan');
  // With sample: true (row opened), exact percentiles are computed and cached
  const [sampled] = adapter.getTargets({ sample: true });
  assert.ok(sampled.robustMax >= 190 && sampled.robustMax <= 200, `sampled robustMax ~197, got ${sampled.robustMax}`);

  // In-place voxel edit + notify({ recalculateDomain: true }) invalidates cached stats
  for (let i = 0; i < 1023; i++) img[i] = 500 + (i % 100);
  adapter.notify({ recalculateDomain: true });
  const [refreshed] = adapter.getTargets({ sample: true });
  assert.ok(refreshed.robustMax >= 590 && refreshed.robustMax <= 600, `refreshed robustMax ~597, got ${refreshed.robustMax}`);

  // Swapping lazy getter to a different viewer disposes the old viewer's listeners immediately
  const nvB = createFakeNiivue1([]);
  currentNv = nvB;
  adapter.getTargets({ sample: false });
  assert.equal(nvA.listenerCount('volumeLoaded'), 0, 'swapped-out viewer must be disposed immediately');
  assert.equal(nvB.listenerCount('volumeLoaded'), 1, 'replacement viewer must be bound');

  unsub();
  assert.equal(nvB.listenerCount('volumeLoaded'), 0);
});

test('sampleOrderStatsAsync yields in chunks, matches sampleOrderStats bit-for-bit, supports abort, and preserves complementary sign symmetry', async () => {
  // Complementary sign symmetry for non-0.02/0.98 pairs too (e.g. 0.14 / 0.86)
  const pos = Float32Array.from({ length: 51 }, (_, i) => i + 1);
  const neg = Float32Array.from({ length: 51 }, (_, i) => -(i + 1));
  const posStats = sampleOrderStats(pos, { lowPct: 0.14, highPct: 0.86 });
  const negStats = sampleOrderStats(neg, { lowPct: 0.14, highPct: 0.86 });
  assert.equal(negStats.low, -posStats.high);
  assert.equal(negStats.high, -posStats.low);

  // Large volume (> 65536) yields across chunks and matches sync bit-for-bit
  const n = 200_000;
  const big = new Uint16Array(n);
  for (let i = 0; i < n; i++) big[i] = (i % 256 === 0) ? 0 : (100 + (i % 500));
  big[n - 1] = 65535;
  let yields = 0;
  const syncRes = sampleOrderStats(big, { lowPct: 0.02, highPct: 0.98 });
  const asyncRes = await sampleOrderStatsAsync(big, {
    lowPct: 0.02,
    highPct: 0.98,
    budgetMs: 0.001,
    yieldTask: async () => {
      yields++;
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  });
  assert.ok(yields >= 2, `expected multi-chunk yielding, got ${yields}`);
  assert.deepEqual(asyncRes, syncRes);

  // AbortSignal stops mid-scan and returns null
  const controller = new AbortController();
  let abortedYields = 0;
  const abortedRes = await sampleOrderStatsAsync(big, {
    lowPct: 0.02,
    highPct: 0.98,
    budgetMs: 0.001,
    signal: controller.signal,
    yieldTask: async () => {
      abortedYields++;
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  });
  assert.equal(abortedRes, null);
  assert.equal(abortedYields, 1);
});

test('adapter.ensureTargetStats shares in-flight scans with autoRange and survives background signal abort', async () => {
  const n = 200_000;
  const img = new Uint16Array(n);
  for (let i = 0; i < n - 1; i++) img[i] = 100 + (i % 100);
  img[n - 1] = 65535;
  const vol = {
    name: 'large-fluo.nii',
    img,
    calMin: 0,
    calMax: 65535,
    robustMin: 0,
    robustMax: 65535,
    globalMin: 0,
    globalMax: 65535,
    hdr: { datatypeCode: 512, scl_slope: 1, scl_inter: 0 },
  };
  const nv = createFakeNiivue1([vol]);
  const adapter = createNiivueContrastAdapter(nv);
  const [unsampled] = adapter.getTargets({ sample: false });
  assert.equal(unsampled.robustMax, 65535);

  // Start background refinement with an AbortController, immediately call autoRange (joins same scan),
  // then abort background signal -> autoRange must STILL succeed without being aborted!
  const bgController = new AbortController();
  const bgPromise = adapter.ensureTargetStats(unsampled.id, { signal: bgController.signal, budgetMs: 0.001 });
  const autoPromise = adapter.autoRange(unsampled.id);
  assert.equal(typeof autoPromise?.then, 'function', 'large unsampled volume autoRange runs asynchronously');
  bgController.abort();

  const [bgResult, autoResult] = await Promise.all([bgPromise, autoPromise]);
  assert.equal(bgResult, null, 'aborted background waiter resolves null');
  assert.ok(autoResult && autoResult.max >= 190 && autoResult.max <= 200, `autoRange succeeded after bg abort: ${JSON.stringify(autoResult)}`);

  // Subsequent autoRange is now cached and synchronous
  const syncAuto = adapter.autoRange(unsampled.id);
  assert.equal(typeof syncAuto?.then, 'undefined', 'cached autoRange returns synchronously');
  assert.deepEqual(syncAuto, autoResult);
});

test('same-tick retry after aborting the last waiter starts a fresh scan instead of joining the aborted entry', async () => {
  const n = 200_000;
  const img = new Uint16Array(n);
  for (let i = 0; i < n - 1; i++) img[i] = 100 + (i % 100);
  img[n - 1] = 65535;
  const vol = {
    name: 'retry.nii',
    img,
    calMin: 0,
    calMax: 65535,
    robustMin: 0,
    robustMax: 65535,
    globalMin: 0,
    globalMax: 65535,
    hdr: { datatypeCode: 512, scl_slope: 1, scl_inter: 0 },
  };
  const adapter = createNiivueContrastAdapter(createFakeNiivue1([vol]));
  const [target] = adapter.getTargets({ sample: false });

  // Cancel the only waiter and immediately retry on the same tick (before the aborted scan settles)
  const firstController = new AbortController();
  const abortedPromise = adapter.ensureTargetStats(target.id, { signal: firstController.signal, budgetMs: 0.001 });
  firstController.abort();

  const retryStatsPromise = adapter.ensureTargetStats(target.id, { budgetMs: 0.001 });
  const retryAutoPromise = adapter.autoRange(target.id);

  const [abortedRes, retryStats, retryAuto] = await Promise.all([abortedPromise, retryStatsPromise, retryAutoPromise]);
  assert.equal(abortedRes, null, 'aborted first waiter resolves null');
  assert.ok(retryStats && retryStats.robustMax >= 190 && retryStats.robustMax <= 200, `immediate retry ensureTargetStats succeeded: ${JSON.stringify(retryStats)}`);
  assert.ok(retryAuto && retryAuto.max >= 190 && retryAuto.max <= 200, `immediate retry autoRange succeeded: ${JSON.stringify(retryAuto)}`);

  // Even when a single chunk finishes all voxels (large budgetMs), sampleOrderStatsAsync yields once before sorting
  let singleChunkYields = 0;
  const stats = await sampleOrderStatsAsync(img, {
    lowPct: 0.02,
    highPct: 0.98,
    budgetMs: 60_000,
    yieldTask: async () => {
      singleChunkYields++;
      await Promise.resolve();
    },
  });
  assert.equal(singleChunkYields, 1, 'final scan chunk must yield before the 65536-sample sort');
  assert.ok(stats && stats.high >= 190 && stats.high <= 200);
});

test('4D frame switch mid-scan rejects stale ensureTargetStats and autoRange instead of returning new frame header bounds', async () => {
  const frameLen = 100_000;
  const img = new Uint16Array(frameLen * 2);
  for (let i = 0; i < frameLen - 1; i++) img[i] = 100 + (i % 100);
  img[frameLen - 1] = 65535;
  for (let i = 0; i < frameLen - 1; i++) img[frameLen + i] = 400 + (i % 100);
  img[frameLen * 2 - 1] = 65535;
  const vol4d = {
    name: 'bold4d.nii',
    img,
    frame4D: 0,
    calMin: 0,
    calMax: 65535,
    robustMin: 0,
    robustMax: 65535,
    globalMin: 0,
    globalMax: 65535,
    hdr: { datatypeCode: 512, dims: [4, 100, 100, 10, 2], scl_slope: 1, scl_inter: 0 },
  };
  const nv = createFakeNiivue1([vol4d]);
  const adapter = createNiivueContrastAdapter(nv);
  const [target] = adapter.getTargets({ sample: false });

  // Kick off frame-0 scan and autoRange, then switch to frame 1 before the scan finishes
  const statsP = adapter.ensureTargetStats(target.id, { budgetMs: 0.001 });
  const autoP = adapter.autoRange(target.id);
  vol4d.frame4D = 1;

  const [staleStats, staleAuto] = await Promise.all([statsP, autoP]);
  assert.equal(staleStats, null, 'stale frame-0 ensureTargetStats must resolve null after switching to frame 1');
  assert.equal(staleAuto, null, 'stale frame-0 autoRange must resolve null instead of returning frame-1 header bounds');

  // Calling autoRange on frame 1 now samples frame 1 cleanly
  const frame1Auto = await adapter.autoRange(target.id);
  assert.ok(frame1Auto && frame1Auto.max >= 490 && frame1Auto.max <= 500, `frame-1 autoRange ~497, got ${JSON.stringify(frame1Auto)}`);
});

test('custom options.autoRange short-circuits before async voxel scan, and falls back to async scan when returning null', async () => {
  const n = 100_000;
  const img = new Uint16Array(n);
  for (let i = 0; i < n - 1; i++) img[i] = 100 + (i % 100);
  img[n - 1] = 65535;
  const vol = {
    name: 'custom.nii',
    img,
    calMin: 0,
    calMax: 65535,
    robustMin: 0,
    robustMax: 65535,
    globalMin: 0,
    globalMax: 65535,
    hdr: { datatypeCode: 512, scl_slope: 1, scl_inter: 0 },
  };
  let customReturn = [25, 250];
  let customCalls = 0;
  const adapter = createNiivueContrastAdapter(createFakeNiivue1([vol]), {
    autoRange: () => {
      customCalls++;
      return customReturn;
    },
  });
  const [target] = adapter.getTargets({ sample: false });

  // Custom range returns synchronously without waiting for an async scan
  const direct = adapter.autoRange(target.id);
  assert.deepEqual(direct, { min: 25, max: 250 });
  assert.equal(customCalls, 1);

  // Returning null falls through to the async scan without invoking options.autoRange a second time
  customReturn = null;
  const fallbackPromise = adapter.autoRange(target.id);
  assert.equal(typeof fallbackPromise?.then, 'function');
  const fallback = await fallbackPromise;
  assert.ok(fallback && fallback.max >= 190 && fallback.max <= 200);
  assert.equal(customCalls, 2);

  // Cache-independence: custom autoRange gives the exact same result before and after stats caching
  // even when header bounds disagree with voxel variance.
  const equalHeaderVaryingVoxels = {
    name: 'equal-hdr.nii',
    img,
    calMin: 0,
    calMax: 0,
    robustMin: 0,
    robustMax: 0,
    globalMin: 0,
    globalMax: 0,
    hdr: { datatypeCode: 512, scl_slope: 1, scl_inter: 0 },
  };
  const varyingHeaderConstVoxels = {
    name: 'const-vox.nii',
    img: new Uint16Array(n).fill(42),
    calMin: 0,
    calMax: 100,
    robustMin: 0,
    robustMax: 100,
    globalMin: 0,
    globalMax: 100,
    hdr: { datatypeCode: 512, scl_slope: 1, scl_inter: 0 },
  };
  const overrideAdapter = createNiivueContrastAdapter(
    createFakeNiivue1([equalHeaderVaryingVoxels, varyingHeaderConstVoxels]),
    { autoRange: () => [11, 19] },
  );
  const [tEqualHdr, tConstVox] = overrideAdapter.getTargets({ sample: false });
  assert.deepEqual(overrideAdapter.autoRange(tEqualHdr.id), { min: 11, max: 19 });
  assert.deepEqual(overrideAdapter.autoRange(tConstVox.id), { min: 11, max: 19 });
  await overrideAdapter.ensureTargetStats(tEqualHdr.id);
  await overrideAdapter.ensureTargetStats(tConstVox.id);
  assert.deepEqual(overrideAdapter.autoRange(tEqualHdr.id), { min: 11, max: 19 }, 'override stays identical after caching for equal-header volume');
  assert.deepEqual(overrideAdapter.autoRange(tConstVox.id), { min: 11, max: 19 }, 'override stays identical after caching for constant-voxel volume');

  // Exact 65,536 / 65,537 async yielding boundary
  const atLimit = new Uint16Array(65_536);
  const aboveLimit = new Uint16Array(65_537);
  for (let i = 0; i < aboveLimit.length; i++) {
    if (i < atLimit.length) atLimit[i] = i % 1000;
    aboveLimit[i] = i % 1000;
  }
  let yieldsAtLimit = 0;
  const resAtLimit = await sampleOrderStatsAsync(atLimit, {
    lowPct: 0.02,
    highPct: 0.98,
    yieldTask: async () => { yieldsAtLimit++; },
  });
  assert.equal(yieldsAtLimit, 0, '65,536 voxels stays on synchronous fast path');
  assert.ok(resAtLimit && resAtLimit.high > resAtLimit.low);

  const abortAbove = new AbortController();
  let yieldsAbove = 0;
  const resAbove = await sampleOrderStatsAsync(aboveLimit, {
    lowPct: 0.02,
    highPct: 0.98,
    budgetMs: 60_000,
    signal: abortAbove.signal,
    yieldTask: async () => {
      yieldsAbove++;
      abortAbove.abort();
    },
  });
  assert.equal(yieldsAbove, 1, '65,537 voxels yields before finalization');
  assert.equal(resAbove, null, 'aborting at the 65,537-voxel yield prevents finalization');
});
