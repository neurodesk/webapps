import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  applyNiivueLayout,
  bindViewerToolbar,
  createNiivueWorkspace,
  createSyncedViewerGroup,
  NIIVUE_MULTIPLANAR_TYPE,
  NIIVUE_SHOW_RENDER,
  NIIVUE_SLICE_TYPE,
} from '../src/viewer/niivueWorkspace.js';
import { brainMaskColormap } from '../src/viewer/labelColormap.js';
import { createStatusReporter, errorMessage } from '../src/ui/statusReporter.js';
import { createViewerToolbar } from '../src/elements/viewer-toolbar.js';
import { ProgressManager } from '../src/ui/ProgressManager.js';

function makeMockNv() {
  const listeners = new Map();
  const calls = {
    attachTo: [],
    loadVolumes: [],
    removeAllVolumes: 0,
    setVolume: [],
    broadcastTo: [],
    drawScene: 0,
    destroy: 0,
    crosshairPos: [0.5, 0.5, 0.5],
  };
  const nv = {
    volumes: [],
    sliceType: null,
    multiplanarType: null,
    showRender: null,
    isLegendVisible: true,
    crosshairGap: 0,
    is3DCrosshairVisible: false,
    async attachTo(id) {
      calls.attachTo.push(id);
    },
    async loadVolumes(layers) {
      calls.loadVolumes.push(layers);
      this.volumes = layers.map((l, i) => ({ id: `v${i}`, name: l.name, opacity: l.opacity ?? 1 }));
    },
    async removeAllVolumes() {
      calls.removeAllVolumes += 1;
      this.volumes = [];
    },
    async setVolume(index, opts) {
      calls.setVolume.push({ index, opts });
      if (this.volumes[index]) Object.assign(this.volumes[index], opts);
    },
    broadcastTo(targets) {
      calls.broadcastTo.push(targets);
    },
    getCrosshairPos() {
      return [...calls.crosshairPos];
    },
    setCrosshairPos(pos) {
      calls.crosshairPos = [...pos];
    },
    drawScene() {
      calls.drawScene += 1;
    },
    destroy() {
      calls.destroy += 1;
    },
    createExtensionContext() {
      const ctx = {
        disposed: false,
        on(name, fn) {
          listeners.set(name, fn);
        },
        dispose() {
          this.disposed = true;
          listeners.clear();
        },
      };
      return ctx;
    },
    emit(name, detail) {
      listeners.get(name)?.({ detail });
    },
    _calls: calls,
  };
  return nv;
}

test('applyNiivueLayout configures NiiVue 1.0 grid multiplanar and single-plane slice types', () => {
  const nv = makeMockNv();
  assert.equal(applyNiivueLayout(nv, 'multiplanar'), true);
  assert.equal(nv.sliceType, NIIVUE_SLICE_TYPE.MULTIPLANAR);
  assert.equal(nv.multiplanarType, NIIVUE_MULTIPLANAR_TYPE.GRID);
  assert.equal(nv.showRender, NIIVUE_SHOW_RENDER.ALWAYS);
  assert.equal(nv._calls.drawScene, 1);

  assert.equal(applyNiivueLayout(nv, 'axial', { redraw: false }), true);
  assert.equal(nv.sliceType, NIIVUE_SLICE_TYPE.AXIAL);
  assert.equal(nv._calls.drawScene, 1);

  assert.equal(applyNiivueLayout(nv, 'unknown'), false);
});

test('createNiivueWorkspace attaches lazily, serializes loads, preserves crosshair, and binds toolbar', async () => {
  const dom = new JSDOM(`<!doctype html>
    <div id="viewer">
      <canvas id="gl1"></canvas>
      <p id="emptyState"></p>
      <p id="viewerNotice" hidden></p>
      <p id="location"></p>
    </div>`);
  const doc = dom.window.document;
  const toolbar = createViewerToolbar({ contrast: false, overlay: true, colormap: false, download: false, screenshot: false }, doc);
  doc.getElementById('viewer').prepend(toolbar);

  const nv = makeMockNv();
  let created = 0;
  const ws = createNiivueWorkspace({
    document: doc,
    canvas: 'gl1',
    toolbar,
    emptyState: 'emptyState',
    locationEl: 'location',
    noticeEl: 'viewerNotice',
    overlayOpacity: 0.65,
    createViewer: () => {
      created += 1;
      return nv;
    },
  });

  // Lazy attachment does not construct NiiVue until first render.
  assert.equal(created, 0);
  assert.equal(toolbar.control('overlayOpacity').value, '0.65');
  assert.equal(toolbar.control('overlayOpacityValue').textContent, '65%');

  const fileA = { name: 'a.nii.gz' };
  const overlayA = { name: 'seg.nii.gz' };
  await ws.loadLayers(
    [{ url: fileA, name: fileA.name }, { url: overlayA, name: overlayA.name, opacity: 0.65 }],
    { baseKey: fileA, preserveCrosshair: true },
  );

  assert.equal(created, 1);
  assert.deepEqual(nv._calls.attachTo, ['gl1']);
  assert.equal(doc.getElementById('emptyState').hidden, true);
  assert.equal(doc.getElementById('viewerNotice').hidden, true);

  // Move crosshair, reload with same baseKey -> crosshair preserved.
  nv.setCrosshairPos([0.2, 0.3, 0.4]);
  await ws.loadLayers([{ url: fileA, name: fileA.name }], { baseKey: fileA, preserveCrosshair: true });
  assert.deepEqual(nv.getCrosshairPos(), [0.2, 0.3, 0.4]);

  // Location readout updates on NiiVue locationChange event.
  nv.emit('locationChange', { string: '12×34×56 mm 120.5' });
  assert.equal(doc.getElementById('location').textContent, '12×34×56 mm 120.5');

  // Toolbar view change updates sliceType and active tab.
  const axialTab = toolbar.querySelector('[data-view="axial"]');
  axialTab.click();
  assert.equal(nv.sliceType, NIIVUE_SLICE_TYPE.AXIAL);
  assert.equal(ws.getLayout(), 'axial');

  // Clearing removes all volumes and restores empty state.
  await ws.clear();
  assert.equal(nv._calls.removeAllVolumes, 1);
  assert.equal(doc.getElementById('emptyState').hidden, false);

  ws.destroy();
  assert.equal(nv._calls.destroy, 1);
});

test('createNiivueWorkspace skips superseded queued renders and surfaces render errors in noticeEl', async () => {
  const dom = new JSDOM('<!doctype html><canvas id="gl1"></canvas><p id="notice" hidden></p>');
  const doc = dom.window.document;
  const nv = makeMockNv();
  const seen = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const errors = [];

  const ws = createNiivueWorkspace({
    document: doc,
    canvas: 'gl1',
    noticeEl: 'notice',
    createViewer: () => nv,
    onError: (err) => errors.push(err.message),
  });

  const p1 = ws.render(async () => {
    seen.push('first-start');
    await firstGate;
    seen.push('first-end');
  });
  const p2 = ws.render(async () => {
    seen.push('second');
  });
  const p3 = ws.render(async () => {
    seen.push('third');
    throw new Error('WebGL lost');
  });
  releaseFirst();
  await Promise.all([p1, p2, p3]);

  assert.deepEqual(seen, ['third']);
  assert.equal(doc.getElementById('notice').hidden, false);
  assert.match(doc.getElementById('notice').textContent, /WebGL lost/);
  assert.deepEqual(errors, ['WebGL lost']);
});

test('createSyncedViewerGroup links broadcastTo pairs, syncs layout, and renders yoked location', async () => {
  const dom = new JSDOM(`<!doctype html>
    <div id="viewer">
      <canvas id="glFixed"></canvas>
      <canvas id="glMoving"></canvas>
      <canvas id="glResliced"></canvas>
      <p id="emptyState"></p>
      <p id="location"></p>
      <p id="viewerError" hidden></p>
    </div>`);
  const doc = dom.window.document;
  const nvs = { fixed: makeMockNv(), moving: makeMockNv(), resliced: makeMockNv() };
  const toolbar = createViewerToolbar({ contrast: false, overlay: false, colormap: false, download: false, screenshot: false }, doc);
  const registered = [];

  const group = createSyncedViewerGroup({
    document: doc,
    toolbar,
    locationEl: 'location',
    emptyState: 'emptyState',
    viewerErrorEl: 'viewerError',
    panes: [
      { id: 'fixed', label: 'Fixed', canvas: 'glFixed', viewer: nvs.fixed, yoked: true, meshXRay: 0.08 },
      { id: 'moving', label: 'Moving', canvas: 'glMoving', viewer: nvs.moving, meshXRay: 0.08 },
      { id: 'resliced', label: 'Resliced', canvas: 'glResliced', viewer: nvs.resliced, yoked: true, meshXRay: 0.08 },
    ],
    syncPairs: [['fixed', 'resliced']],
    registerViewer: (id, adapter) => registered.push({ id, adapter }),
    createNiivueAdapter: (nv, opts) => ({ nv, opts }),
  });

  assert.equal(group.contrastTargets().length, 3);
  assert.deepEqual(registered.map((r) => r.id), ['fixed', 'moving', 'resliced']);

  await group.attach();
  assert.equal(group.isReady(), true);
  assert.deepEqual(nvs.fixed._calls.broadcastTo, [[nvs.resliced]]);
  assert.deepEqual(nvs.resliced._calls.broadcastTo, [[nvs.fixed]]);

  // Yoked location combines Fixed and Resliced values.
  nvs.fixed.emit('locationChange', { mm: [10.4, -20.2, 30.6], values: [{ value: 120 }] });
  assert.equal(doc.getElementById('location').textContent, '10×-20×31 mm  Fixed 120 · Resliced —');

  nvs.resliced.emit('locationChange', { mm: [10.4, -20.2, 30.6], values: [{ value: 98.5 }] });
  assert.equal(doc.getElementById('location').textContent, '10×-20×31 mm  Fixed 120 · Resliced 98.50');

  // Unlinked moving pane reports only Moving.
  nvs.moving.emit('locationChange', { mm: [1, 2, 3], values: [{ value: 42 }] });
  assert.equal(doc.getElementById('location').textContent, '1×2×3 mm  Moving 42');

  // Layout change updates all 3 panes.
  group.applyLayout('coronal');
  for (const nv of Object.values(nvs)) {
    assert.equal(nv.sliceType, NIIVUE_SLICE_TYPE.CORONAL);
  }

  // Clearing resliced pane clears its yoked intensity.
  await group.clearPane('resliced');
  assert.equal(doc.getElementById('location').textContent, '10×-20×31 mm  Fixed 120 · Resliced —');

  // Re-calling registerViewers after constructor registration is a no-op.
  assert.equal(group.registerViewers(() => { throw new Error('should not re-register'); }, () => ({})), false);

  // Deferred viewer registration registers every pane once (after automation is registered).
  const deferredGroup = createSyncedViewerGroup({
    document: doc,
    panes: [
      { id: 'fixed', label: 'Fixed', canvas: 'glFixed', viewer: makeMockNv() },
      { id: 'moving', label: 'Moving', canvas: 'glMoving', viewer: makeMockNv() },
    ],
  });
  const deferredRegistered = [];
  assert.equal(deferredGroup.registerViewers(
    (id, adapter) => deferredRegistered.push([id, adapter]),
    (nv, opts) => ({ nv, tabs: opts.tabs }),
  ), true);
  assert.deepEqual(deferredRegistered.map(([id]) => id), ['fixed', 'moving']);
  assert.equal(deferredGroup.registerViewers(() => { throw new Error('should not re-register'); }, () => ({})), false);
  deferredGroup.destroy();

  group.destroy();
  assert.equal(group.isReady(), false);
  for (const nv of Object.values(nvs)) assert.equal(nv._calls.destroy, 1);
});

test('bindViewerToolbar routes view, overlay, colormap, and screenshot events and unbinds on dispose', () => {
  const dom = new JSDOM('<!doctype html><div></div>');
  const doc = dom.window.document;
  const toolbar = createViewerToolbar({ contrast: false, overlay: true, colormap: true, download: false, screenshot: true }, doc);
  const events = [];

  const binding = bindViewerToolbar(toolbar, null, {
    overlayOpacity: 0.7,
    onViewChange: (v) => events.push(['view', v]),
    onOverlayChange: (v) => events.push(['overlay', v]),
    onColormapChange: (v) => events.push(['colormap', v]),
    onScreenshot: () => events.push(['shot']),
  });

  toolbar.querySelector('[data-view="sagittal"]').click();
  const slider = toolbar.control('overlayOpacity');
  slider.value = '0.4';
  slider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const cmap = toolbar.control('colormapSelect');
  cmap.value = 'red';
  cmap.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  toolbar.control('screenshotViewer').click();

  assert.deepEqual(events, [
    ['view', 'sagittal'],
    ['overlay', 0.4],
    ['colormap', 'red'],
    ['shot'],
  ]);

  binding.dispose();
  toolbar.control('screenshotViewer').click();
  assert.equal(events.length, 4);
});

test('createStatusReporter updates ProgressManager and console log with channel routing', () => {
  const dom = new JSDOM('<!doctype html><footer id="status"><span id="statusText"></span><progress id="progress"></progress></footer>');
  const doc = dom.window.document;
  const progress = new ProgressManager({
    barElement: doc.getElementById('progress'),
    textElement: doc.getElementById('statusText'),
  });
  const logs = [];
  const log = { log: (msg, level, ch) => logs.push({ msg, level, ch }) };
  const status = createStatusReporter({ progress, log, channel: 'technical', errorChannel: 'analysis' });

  status('Loaded image');
  assert.equal(doc.getElementById('statusText').textContent, 'Loaded image');
  assert.equal(doc.getElementById('statusText').classList.contains('error'), false);
  assert.deepEqual(logs.at(-1), { msg: 'Loaded image', level: 'info', ch: 'technical' });

  status('Invalid header', true);
  assert.equal(doc.getElementById('statusText').textContent, 'Invalid header');
  assert.equal(doc.getElementById('statusText').classList.contains('error'), true);
  assert.deepEqual(logs.at(-1), { msg: 'Invalid header', level: 'error', ch: 'analysis' });

  assert.equal(errorMessage(new Error('Boom')), 'Boom');
  assert.equal(errorMessage(''), 'Unknown error');
  assert.deepEqual(brainMaskColormap().labels, ['', 'Brain mask']);
});
