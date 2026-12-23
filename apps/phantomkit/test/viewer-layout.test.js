import assert from 'node:assert/strict';
import test from 'node:test';
import { MULTIPLANAR_TYPE, NiiVue, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';
import {
  VIEWER_TABS,
  applyViewerLayout,
  createViewerViewController,
  resolveResultViewAction,
  setOverlayOpacity,
} from '../src/viewer-layout.js';

const REMOVED_0X_METHODS = new Set(['setSliceType', 'setMultiplanarLayout', 'setOpacity']);

function createStrictNiivue1Mock({ volumeCount = 2 } = {}) {
  const drawCalls = [];
  const setVolumeCalls = [];
  const state = {
    sliceType: SLICE_TYPE.MULTIPLANAR,
    multiplanarType: MULTIPLANAR_TYPE.AUTO,
    showRender: SHOW_RENDER.NEVER,
    volumes: Array.from({ length: volumeCount }, (_, idx) => ({ id: `vol-${idx}`, opacity: 1 })),
    drawScene() {
      drawCalls.push({
        sliceType: state.sliceType,
        multiplanarType: state.multiplanarType,
        showRender: state.showRender,
      });
    },
    async setVolume(index, options) {
      setVolumeCalls.push({ index, options });
      if (state.volumes[index] && options.opacity !== undefined) {
        state.volumes[index].opacity = options.opacity;
      }
    },
  };

  const nv = new Proxy(state, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && REMOVED_0X_METHODS.has(prop)) {
        throw new TypeError(`Removed NiiVue 0.x API accessed: nv.${prop}`);
      }
      if (prop === 'opts') {
        throw new Error('Layout switching must use NiiVue 1.0 top-level properties, not nv.opts');
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  return { nv, state, drawCalls, setVolumeCalls };
}

test('NiiVue 1.0 prototype exposes setter/method API used by PhantomKit and omits removed 0.x methods', () => {
  const proto = Object.getPrototypeOf(NiiVue.prototype);
  for (const prop of ['sliceType', 'multiplanarType', 'showRender']) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, prop);
    assert.equal(typeof descriptor?.set, 'function', `expected NiiVue 1.0 setter for ${prop}`);
  }
  for (const method of ['drawScene', 'setVolume', 'removeAllVolumes', 'attachToCanvas', 'createExtensionContext']) {
    assert.equal(typeof NiiVue.prototype[method], 'function', `expected NiiVue 1.0 method ${method}`);
  }
  for (const removed of REMOVED_0X_METHODS) {
    assert.equal(NiiVue.prototype[removed], undefined, `removed 0.x method ${removed} must not exist`);
  }
});

test('all 5 viewer layout tabs switch NiiVue 1.0 layout properties and redraw without calling 0.x methods', () => {
  const { nv, state, drawCalls } = createStrictNiivue1Mock();

  const expectedByView = [
    ['multiplanar', SLICE_TYPE.MULTIPLANAR, MULTIPLANAR_TYPE.GRID, SHOW_RENDER.ALWAYS],
    ['axial', SLICE_TYPE.AXIAL, MULTIPLANAR_TYPE.GRID, SHOW_RENDER.ALWAYS],
    ['coronal', SLICE_TYPE.CORONAL, MULTIPLANAR_TYPE.GRID, SHOW_RENDER.ALWAYS],
    ['sagittal', SLICE_TYPE.SAGITTAL, MULTIPLANAR_TYPE.GRID, SHOW_RENDER.ALWAYS],
    ['render', SLICE_TYPE.RENDER, MULTIPLANAR_TYPE.GRID, SHOW_RENDER.ALWAYS],
  ];

  const layoutTabs = VIEWER_TABS.filter(([id]) => id !== 'report').map(([id]) => id);
  assert.deepEqual(layoutTabs, ['multiplanar', 'axial', 'coronal', 'sagittal', 'render']);

  for (const [viewId, sliceType, multiplanarType, showRender] of expectedByView) {
    applyViewerLayout(nv, viewId);
    assert.equal(state.sliceType, sliceType, `${viewId}: sliceType`);
    assert.equal(state.multiplanarType, multiplanarType, `${viewId}: multiplanarType`);
    assert.equal(state.showRender, showRender, `${viewId}: showRender`);
  }
  assert.equal(drawCalls.length, 5);
  assert.deepEqual(
    drawCalls.map((c) => c.sliceType),
    [SLICE_TYPE.MULTIPLANAR, SLICE_TYPE.AXIAL, SLICE_TYPE.CORONAL, SLICE_TYPE.SAGITTAL, SLICE_TYPE.RENDER],
  );
});

test('viewer view controller handles Report tab round-trip and deferred initial layout', () => {
  const { nv, state, drawCalls } = createStrictNiivue1Mock();
  let viewerReady = false;
  let loaded = false;
  let reportHidden = true;
  let canvasHidden = false;
  let emptyStateHidden = false;
  let renderReportCount = 0;
  let activeTab = 'multiplanar';

  const controller = createViewerViewController({
    nv,
    isViewerReady: () => viewerReady,
    hasLoadedSession: () => loaded,
    setReportHidden: (v) => {
      reportHidden = v;
    },
    setCanvasHidden: (v) => {
      canvasHidden = v;
    },
    setEmptyStateHidden: (v) => {
      emptyStateHidden = v;
    },
    renderReport: () => {
      renderReportCount += 1;
    },
    setActiveTab: (id) => {
      activeTab = id;
    },
  });

  // Switching before WebGL viewer finishes attaching updates tab state without touching nv.
  controller.setView('axial');
  assert.equal(activeTab, 'axial');
  assert.equal(drawCalls.length, 0);

  // Once attached, applyCurrentLayout applies the pending view.
  viewerReady = true;
  controller.applyCurrentLayout();
  assert.equal(state.sliceType, SLICE_TYPE.AXIAL);
  assert.equal(drawCalls.length, 1);

  // Switching to Report hides canvas & empty state, renders report, and does not redraw nv.
  loaded = true;
  controller.setView('report');
  assert.equal(controller.getCurrentView(), 'report');
  assert.equal(reportHidden, false);
  assert.equal(canvasHidden, true);
  assert.equal(emptyStateHidden, true);
  assert.equal(renderReportCount, 1);
  assert.equal(activeTab, 'report');
  assert.equal(drawCalls.length, 1);

  // Returning from Report to 3-Plane restores canvas, keeps emptyState hidden for loaded session, and sets multiplanar grid.
  controller.setView('multiplanar');
  assert.equal(controller.getCurrentView(), 'multiplanar');
  assert.equal(reportHidden, true);
  assert.equal(canvasHidden, false);
  assert.equal(emptyStateHidden, true);
  assert.equal(activeTab, 'multiplanar');
  assert.equal(state.sliceType, SLICE_TYPE.MULTIPLANAR);
  assert.equal(state.multiplanarType, MULTIPLANAR_TYPE.GRID);
  assert.equal(state.showRender, SHOW_RENDER.ALWAYS);
  assert.equal(drawCalls.length, 2);

  // Returning from Report with no loaded session shows emptyState again.
  loaded = false;
  controller.setView('report');
  controller.setView('render');
  assert.equal(emptyStateHidden, false);
  assert.equal(state.sliceType, SLICE_TYPE.RENDER);
  assert.equal(drawCalls.length, 3);
});

test('setOverlayOpacity uses NiiVue 1.0 setVolume and guards missing overlay volume', async () => {
  const { nv, state, setVolumeCalls } = createStrictNiivue1Mock({ volumeCount: 2 });
  const updated = await setOverlayOpacity(nv, 0.45);
  assert.equal(updated, true);
  assert.deepEqual(setVolumeCalls, [{ index: 1, options: { opacity: 0.45 } }]);
  assert.equal(state.volumes[1].opacity, 0.45);

  const single = createStrictNiivue1Mock({ volumeCount: 1 });
  const skipped = await setOverlayOpacity(single.nv, 0.45);
  assert.equal(skipped, false);
  assert.deepEqual(single.setVolumeCalls, []);
});

test('result viewing paths route Report return, overlay toggle, DWI maps, and tabular artifacts', () => {
  assert.deepEqual(
    resolveResultViewAction('vial_overlay', {
      currentView: 'report',
      viewerDisplayKind: 'overlay',
      viewerReady: true,
      volumeCount: 2,
      hasFile: true,
      hasOutput: true,
    }),
    { kind: 'toggle-vial-overlay', switchToMultiplanar: true },
  );

  assert.deepEqual(
    resolveResultViewAction('vial_overlay', {
      currentView: 'axial',
      viewerDisplayKind: 'base',
      viewerReady: true,
      volumeCount: 1,
      hasFile: true,
      hasOutput: true,
    }),
    { kind: 'reload-vial-overlay', switchToMultiplanar: false },
  );

  assert.deepEqual(
    resolveResultViewAction('vial_overlay_dwi', {
      currentView: 'report',
      viewerDisplayKind: 'overlay',
      viewerReady: true,
      volumeCount: 2,
      hasFile: true,
      hasOutput: true,
    }),
    { kind: 'view-dwi-overlay', switchToMultiplanar: true },
  );

  for (const stage of ['computed_adc', 'computed_fa', 't1_in_dwi']) {
    assert.deepEqual(
      resolveResultViewAction(stage, {
        currentView: 'report',
        viewerDisplayKind: 'overlay',
        viewerReady: true,
        volumeCount: 2,
        hasFile: true,
        hasOutput: true,
      }),
      { kind: 'view-with-overlay', switchToMultiplanar: true },
    );
  }

  for (const stage of ['warped_reference', 'template_scanner_space', 'dwi_preproc', 'n4_bias_field']) {
    assert.deepEqual(
      resolveResultViewAction(stage, {
        currentView: 'report',
        viewerDisplayKind: 'base',
        viewerReady: true,
        volumeCount: 1,
        hasFile: true,
        hasOutput: true,
      }),
      { kind: 'view-volume', switchToMultiplanar: true },
    );
  }

  assert.deepEqual(
    resolveResultViewAction('qa_report', {
      currentView: 'multiplanar',
      viewerDisplayKind: 'overlay',
      viewerReady: true,
      volumeCount: 2,
      hasFile: true,
      hasOutput: true,
    }),
    { kind: 'view-report', switchToMultiplanar: false },
  );
});
