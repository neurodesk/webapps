// Shared NiiVue 1.0 / NiiVueGPU workspace, toolbar binding, and multi-pane sync helpers.
// Kept free of a direct runtime import of @niivue/niivue so @neurodesk/webapp-components
// stays renderer-agnostic and unit-testable in Node.

export const NIIVUE_SLICE_TYPE = Object.freeze({
  AXIAL: 0,
  CORONAL: 1,
  SAGITTAL: 2,
  MULTIPLANAR: 3,
  RENDER: 4,
});

export const NIIVUE_MULTIPLANAR_TYPE = Object.freeze({
  AUTO: 0,
  COLUMN: 1,
  GRID: 2,
  ROW: 3,
});

export const NIIVUE_SHOW_RENDER = Object.freeze({
  NEVER: 0,
  ALWAYS: 1,
  AUTO: 2,
});

export const NIIVUE_5_VIEWS = Object.freeze([
  Object.freeze({ id: 'multiplanar', label: '3-Plane', active: true }),
  Object.freeze({ id: 'axial', label: 'Axial' }),
  Object.freeze({ id: 'coronal', label: 'Coronal' }),
  Object.freeze({ id: 'sagittal', label: 'Sagittal' }),
  Object.freeze({ id: 'render', label: '3D' }),
]);

export const NIIVUE_4_VIEWS = Object.freeze([
  Object.freeze({ id: 'multiplanar', label: '3-Plane', active: true }),
  Object.freeze({ id: 'axial', label: 'Axial' }),
  Object.freeze({ id: 'coronal', label: 'Coronal' }),
  Object.freeze({ id: 'sagittal', label: 'Sagittal' }),
]);

function resolveElement(target, doc = globalThis.document) {
  if (!target) return null;
  if (typeof target === 'string') return doc?.getElementById(target) ?? null;
  return target;
}

function resolveSliceType(nv, layoutId, enums) {
  const ST = enums?.SLICE_TYPE;
  if (ST) {
    return {
      multiplanar: ST.MULTIPLANAR,
      axial: ST.AXIAL,
      coronal: ST.CORONAL,
      sagittal: ST.SAGITTAL,
      render: ST.RENDER,
    }[layoutId];
  }
  // NiiVue 0.x exposes sliceType* instance properties; NiiVue 1.0 uses numeric SLICE_TYPE enum values.
  if (typeof nv?.setSliceType === 'function' && nv.sliceTypeMultiplanar !== undefined) {
    return {
      multiplanar: nv.sliceTypeMultiplanar,
      axial: nv.sliceTypeAxial,
      coronal: nv.sliceTypeCoronal,
      sagittal: nv.sliceTypeSagittal,
      render: nv.sliceTypeRender,
    }[layoutId];
  }
  return {
    multiplanar: NIIVUE_SLICE_TYPE.MULTIPLANAR,
    axial: NIIVUE_SLICE_TYPE.AXIAL,
    coronal: NIIVUE_SLICE_TYPE.CORONAL,
    sagittal: NIIVUE_SLICE_TYPE.SAGITTAL,
    render: NIIVUE_SLICE_TYPE.RENDER,
  }[layoutId];
}

export function applyNiivueLayout(nv, layoutId, {
  enums = null,
  gridMultiplanar = true,
  redraw = true,
} = {}) {
  if (!nv) return false;
  const sliceType = resolveSliceType(nv, layoutId, enums);
  if (sliceType === undefined) return false;

  if (typeof nv.setSliceType === 'function' && nv.sliceTypeMultiplanar !== undefined) {
    nv.setSliceType(sliceType);
    if (redraw) nv.drawScene?.();
    return true;
  }

  nv.sliceType = sliceType;
  if (layoutId === 'multiplanar' && gridMultiplanar) {
    const MT = enums?.MULTIPLANAR_TYPE ?? NIIVUE_MULTIPLANAR_TYPE;
    const SR = enums?.SHOW_RENDER ?? NIIVUE_SHOW_RENDER;
    nv.multiplanarType = MT.GRID;
    nv.showRender = SR.ALWAYS;
  }
  if (redraw) nv.drawScene?.();
  return true;
}

export function formatLocationIntensity(value) {
  if (value == null || !Number.isFinite(value)) return '—';
  return Number.isInteger(value) ? String(value) : value.toPrecision(4);
}

export function formatLocationMm(mm = []) {
  return mm.map((value) => Math.round(value)).join('×');
}

function getTargetViewer(target) {
  if (!target) return null;
  if (typeof target === 'function') return target();
  if (typeof target.getViewer === 'function') return target.getViewer();
  return target;
}

/**
 * Bind standard events on an `nd-viewer-toolbar` to a NiiVue instance, workspace,
 * synced viewer group, or custom callbacks.
 */
export function bindViewerToolbar(toolbar, target = null, {
  enums = null,
  gridMultiplanar = true,
  overlayOpacity = null,
  onViewChange = null,
  onOverlayChange = null,
  onColormapChange = null,
  onScreenshot = null,
  onDownload = null,
  screenshotName = 'viewer.png',
} = {}) {
  if (!toolbar) {
    return { setActive() {}, setOverlayOpacity() {}, dispose() {} };
  }

  function setOverlayOpacity(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return;
    const slider = toolbar.control?.('overlayOpacity');
    const readout = toolbar.control?.('overlayOpacityValue');
    if (slider) slider.value = String(num);
    if (readout) readout.textContent = `${Math.round(num * 100)}%`;
  }

  if (overlayOpacity !== null) {
    setOverlayOpacity(overlayOpacity);
  }

  const listeners = [];
  const listen = (eventName, handler) => {
    toolbar.addEventListener(eventName, handler);
    listeners.push([eventName, handler]);
  };

  listen('nd-view-change', ({ detail }) => {
    const viewId = detail?.value;
    if (!viewId) return;
    if (onViewChange) {
      onViewChange(viewId);
      return;
    }
    if (typeof target?.setLayout === 'function') {
      target.setLayout(viewId);
    } else if (typeof target?.applyLayout === 'function') {
      target.applyLayout(viewId);
    } else {
      const nv = getTargetViewer(target);
      applyNiivueLayout(nv, viewId, { enums, gridMultiplanar });
    }
    toolbar.setActive?.(viewId);
  });

  if (onOverlayChange || typeof target?.setOverlayOpacity === 'function') {
    listen('nd-overlay-change', ({ detail }) => {
      const value = Number(detail?.value);
      if (!Number.isFinite(value)) return;
      if (onOverlayChange) onOverlayChange(value);
      else target.setOverlayOpacity(value);
    });
  }

  if (onColormapChange || typeof target?.setOverlayColormap === 'function') {
    listen('nd-colormap-change', ({ detail }) => {
      if (onColormapChange) onColormapChange(detail?.value);
      else target.setOverlayColormap(detail?.value);
    });
  }

  if (onScreenshot || target) {
    listen('nd-screenshot', () => {
      if (onScreenshot) {
        onScreenshot();
        return;
      }
      const nv = getTargetViewer(target);
      nv?.saveScene?.(screenshotName);
    });
  }

  if (onDownload) {
    listen('nd-download', () => onDownload());
  }

  return {
    setActive(viewId) {
      toolbar.setActive?.(viewId);
    },
    setOverlayOpacity,
    dispose() {
      for (const [eventName, handler] of listeners.splice(0)) {
        toolbar.removeEventListener(eventName, handler);
      }
    },
  };
}

/**
 * Single-pane NiiVue 1.0 workspace controller.
 * Manages attachment, serialized rendering with revision cancellation, layout tabs,
 * contrast attachment, overlay opacity, crosshair preservation, location readout,
 * error notices, and optional WebMCP viewer registration.
 */
export function createNiivueWorkspace({
  viewer: existingViewer = null,
  createViewer = null,
  canvas = 'gl1',
  toolbar = null,
  emptyState = null,
  locationEl = null,
  noticeEl = null,
  document: doc = globalThis.document,
  lazy = true,
  initialLayout = 'multiplanar',
  initialBaseKey = null,
  gridMultiplanar = true,
  enums = null,
  overlayOpacity: initialOverlayOpacity = null,
  onOverlayOpacityChange = null,
  onViewChange = null,
  onLocation = null,
  formatLocation = (detail) => detail?.string ?? '',
  onError = null,
  configure = null,
  registerAs = null,
  registerViewer = null,
  createNiivueAdapter = null,
  viewIds = ['multiplanar', 'axial', 'coronal', 'sagittal', 'render'],
  unavailableNotice = (error) => `Visualization unavailable. ${error?.message || String(error)}. Downloads remain available.`,
} = {}) {
  let viewer = existingViewer;
  let readyPromise = null;
  let ready = false;
  let destroyed = false;
  let extensionContext = null;
  let currentLayout = initialLayout;
  let overlayOpacity = initialOverlayOpacity ?? 0.6;
  let viewQueue = Promise.resolve();
  let viewRevision = 0;
  let shownBaseKey = initialBaseKey;

  const resolveEmpty = () => resolveElement(emptyState, doc);
  const resolveLocation = () => resolveElement(locationEl, doc);
  const resolveNotice = () => resolveElement(noticeEl, doc);

  function setLayout(layoutId, { redraw = true } = {}) {
    currentLayout = layoutId;
    toolbar?.setActive?.(layoutId);
    if (!viewer || !ready) return false;
    return applyNiivueLayout(viewer, layoutId, { enums, gridMultiplanar, redraw });
  }

  function applyOverlayOpacity(value) {
    overlayOpacity = Number(value);
    if (onOverlayOpacityChange) {
      viewQueue = viewQueue
        .then(() => onOverlayOpacityChange(overlayOpacity, viewer))
        .catch((error) => onError?.(error));
      return viewQueue;
    }
    viewQueue = viewQueue.then(async () => {
      if (!viewer?.volumes || viewer.volumes.length <= 1) return;
      for (let i = 1; i < viewer.volumes.length; i += 1) {
        await viewer.setVolume?.(i, { opacity: overlayOpacity });
      }
    }).catch((error) => onError?.(error));
    return viewQueue;
  }

  const toolbarBinding = toolbar
    ? bindViewerToolbar(toolbar, null, {
        enums,
        gridMultiplanar,
        overlayOpacity: initialOverlayOpacity,
        onViewChange: (viewId) => {
          if (onViewChange) {
            onViewChange(viewId);
            return;
          }
          setLayout(viewId);
        },
        onOverlayChange: (value) => {
          void applyOverlayOpacity(value);
        },
      })
    : null;

  async function attachViewer() {
    if (destroyed) throw new Error('Viewer workspace has been destroyed.');
    if (!viewer) {
      if (typeof createViewer !== 'function') {
        throw new Error('createNiivueWorkspace requires viewer or createViewer.');
      }
      viewer = createViewer();
    }
    const target = resolveElement(canvas, doc);
    if (typeof canvas === 'string' && typeof viewer.attachTo === 'function') {
      await viewer.attachTo(canvas);
    } else if (target && typeof viewer.attachToCanvas === 'function') {
      await viewer.attachToCanvas(target);
    } else if (target?.id && typeof viewer.attachTo === 'function') {
      await viewer.attachTo(target.id);
    } else {
      throw new Error('Could not attach NiiVue to the target canvas.');
    }

    toolbar?.contrast?.attach?.(viewer);
    applyNiivueLayout(viewer, currentLayout, { enums, gridMultiplanar, redraw: false });
    if ('isLegendVisible' in viewer || viewer.isLegendVisible !== undefined) {
      viewer.isLegendVisible = false;
    } else {
      viewer.isLegendVisible = false;
    }

    const locNode = resolveLocation();
    if ((locNode || onLocation) && typeof viewer.createExtensionContext === 'function') {
      extensionContext = viewer.createExtensionContext();
      extensionContext.on('locationChange', (event) => {
        const detail = event?.detail;
        if (onLocation) {
          onLocation(detail);
        } else if (locNode && detail) {
          locNode.textContent = formatLocation(detail);
        }
      });
    }

    await configure?.(viewer);

    if (registerAs && registerViewer && createNiivueAdapter) {
      registerViewer(registerAs, createNiivueAdapter(viewer, {
        tabs: {
          list: () => viewIds.map((id) => ({ id, label: id, active: id === currentLayout })),
          select: (id) => {
            if (onViewChange) onViewChange(id);
            else setLayout(id);
          },
        },
      }));
    }

    ready = true;
    return viewer;
  }

  function ensureReady() {
    readyPromise ??= attachViewer().catch((error) => {
      readyPromise = null;
      throw error;
    });
    return readyPromise;
  }

  if (!lazy) {
    void ensureReady().catch((error) => onError?.(error));
  }

  function queue(task) {
    viewQueue = viewQueue.then(task);
    return viewQueue;
  }

  function render(fn, {
    onBefore = null,
    onRenderError = null,
    showUnavailableNotice = true,
  } = {}) {
    const revision = ++viewRevision;
    onBefore?.();
    const run = viewQueue.then(async () => {
      if (revision !== viewRevision || destroyed) return;
      const nv = await ensureReady();
      if (revision !== viewRevision || destroyed) return;
      await fn(nv, { isCurrent: () => revision === viewRevision && !destroyed });
      if (revision !== viewRevision || destroyed) return;
      const notice = resolveNotice();
      if (notice) notice.hidden = true;
    }).catch((error) => {
      if (revision !== viewRevision || destroyed) return;
      if (showUnavailableNotice) {
        const notice = resolveNotice();
        if (notice) {
          notice.hidden = false;
          notice.textContent = unavailableNotice(error);
        }
      }
      if (onRenderError) onRenderError(error);
      else onError?.(error);
    });
    viewQueue = run;
    return run;
  }

  function loadLayers(layersOrFn, {
    baseKey = undefined,
    preserveCrosshair = false,
    afterLoad = null,
    onBefore = null,
    onRenderError = null,
    showUnavailableNotice = true,
  } = {}) {
    return render(async (nv, ctx) => {
      const layers = typeof layersOrFn === 'function' ? layersOrFn(nv) : layersOrFn;
      const empty = resolveEmpty();
      if (!layers || layers.length === 0) {
        await nv.removeAllVolumes?.();
        shownBaseKey = null;
        if (empty) empty.hidden = false;
        return;
      }
      const key = baseKey !== undefined ? baseKey : layers[0]?.url ?? layers[0]?.name ?? null;
      const shouldKeepCrosshair = preserveCrosshair && shownBaseKey !== null && shownBaseKey === key;
      const crosshair = shouldKeepCrosshair ? nv.getCrosshairPos?.() : null;
      await nv.loadVolumes(layers);
      // Reloading recentres the slices; restore the crosshair and record the loaded base even
      // when a newer view superseded this load, since that view starts from this viewer state.
      if (crosshair) nv.setCrosshairPos?.(crosshair);
      shownBaseKey = key;
      if (!ctx.isCurrent()) return;
      if (afterLoad) {
        await afterLoad(nv, layers);
        if (!ctx.isCurrent()) return;
      }
      if (empty) empty.hidden = true;
    }, { onBefore, onRenderError, showUnavailableNotice });
  }

  function clear() {
    shownBaseKey = null;
    const revision = ++viewRevision;
    viewQueue = viewQueue.then(async () => {
      if (revision !== viewRevision || destroyed) return;
      if (viewer && ready) await viewer.removeAllVolumes?.();
      const empty = resolveEmpty();
      if (empty) empty.hidden = false;
    }).catch((error) => onError?.(error));
    return viewQueue;
  }

  function resetBaseKey() {
    shownBaseKey = null;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    ready = false;
    viewRevision += 1;
    toolbarBinding?.dispose();
    if (extensionContext) {
      try { extensionContext.dispose?.(); } catch { /* best-effort cleanup */ }
      extensionContext = null;
    }
    if (viewer) {
      try { viewer.destroy?.(); } catch { /* best-effort cleanup */ }
    }
  }

  return {
    ensureReady,
    getViewer: () => viewer,
    isReady: () => ready,
    getLayout: () => currentLayout,
    setLayout,
    getOverlayOpacity: () => overlayOpacity,
    setOverlayOpacity(value) {
      toolbarBinding?.setOverlayOpacity(value);
      return applyOverlayOpacity(value);
    },
    queue,
    render,
    loadLayers,
    clear,
    resetBaseKey,
    destroy,
  };
}

/**
 * Multi-pane synchronized NiiVue viewer group (e.g. Fixed / Moving / Resliced).
 * Creates viewer instances up front (so `createViewerToolbar({ contrast: [...] })`
 * can reference them), attaches canvases, links `broadcastTo` pairs, drives yoked
 * mm/intensity readouts, switches layouts across all panes, and disposes cleanly.
 */
export function createSyncedViewerGroup({
  panes,
  syncPairs = [],
  toolbar = null,
  locationEl = null,
  emptyState = null,
  viewerErrorEl = null,
  document: doc = globalThis.document,
  initialLayout = 'multiplanar',
  gridMultiplanar = true,
  enums = null,
  showMmUnit = true,
  configure = null,
  registerViewer = null,
  createNiivueAdapter = null,
  viewIds = ['multiplanar', 'axial', 'coronal', 'sagittal', 'render'],
  onLayoutChange = null,
} = {}) {
  if (!Array.isArray(panes) || panes.length === 0) {
    throw new Error('createSyncedViewerGroup requires at least one pane.');
  }

  const viewers = {};
  const paneMap = new Map();
  const yokedPanes = [];
  const yokedValues = new Map();
  let yokedMm = [];
  const contexts = [];
  let currentLayout = initialLayout;
  let ready = false;
  let destroyed = false;

  for (const pane of panes) {
    const nv = pane.viewer ?? pane.createViewer?.();
    if (!nv) throw new Error(`Pane "${pane.id}" requires viewer or createViewer.`);
    viewers[pane.id] = nv;
    paneMap.set(pane.id, pane);
    if (pane.yoked) {
      yokedPanes.push(pane);
      yokedValues.set(pane.id, null);
    }
  }

  const resolveLoc = () => resolveElement(locationEl, doc);
  const resolveEmpty = () => resolveElement(emptyState, doc);
  const resolveError = () => resolveElement(viewerErrorEl, doc);

  function renderYokedLocation() {
    const el = resolveLoc();
    if (!el || !yokedPanes.length) return;
    const pos = formatLocationMm(yokedMm);
    const unit = showMmUnit ? ' mm' : '';
    const summary = yokedPanes
      .map((pane) => `${pane.label} ${formatLocationIntensity(yokedValues.get(pane.id))}`)
      .join(' · ');
    el.textContent = `${pos}${unit}  ${summary}`;
  }

  function renderSingleLocation(pane, detail) {
    const el = resolveLoc();
    if (!el || !detail) return;
    const pos = formatLocationMm(detail.mm);
    const unit = showMmUnit ? ' mm' : '';
    el.textContent = `${pos}${unit}  ${pane.label} ${formatLocationIntensity(detail.values?.[0]?.value)}`;
  }

  function applyLayout(layoutId) {
    if (!ready) return false;
    currentLayout = layoutId;
    for (const viewer of Object.values(viewers)) {
      applyNiivueLayout(viewer, layoutId, { enums, gridMultiplanar, redraw: true });
    }
    toolbar?.setActive?.(layoutId);
    onLayoutChange?.(layoutId);
    return true;
  }

  const toolbarBinding = toolbar
    ? bindViewerToolbar(toolbar, null, {
        enums,
        gridMultiplanar,
        onViewChange: (layoutId) => {
          applyLayout(layoutId);
        },
      })
    : null;

  async function configurePane(pane) {
    const viewer = viewers[pane.id];
    const target = resolveElement(pane.canvas, doc);
    if (typeof pane.canvas === 'string' && typeof viewer.attachTo === 'function') {
      await viewer.attachTo(pane.canvas);
    } else if (target && typeof viewer.attachToCanvas === 'function') {
      await viewer.attachToCanvas(target);
    } else if (target?.id && typeof viewer.attachTo === 'function') {
      await viewer.attachTo(target.id);
    } else {
      throw new Error(`Could not attach viewer pane "${pane.id}".`);
    }

    applyNiivueLayout(viewer, currentLayout, { enums, gridMultiplanar, redraw: false });
    viewer.crosshairGap = pane.crosshairGap ?? 5;
    viewer.isLegendVisible = false;
    viewer.is3DCrosshairVisible = true;
    if (pane.meshXRay !== undefined) viewer.meshXRay = pane.meshXRay;
    await configure?.(viewer, pane);
    await pane.configure?.(viewer, pane);

    if (typeof viewer.createExtensionContext === 'function') {
      const context = viewer.createExtensionContext();
      context.on('locationChange', (event) => {
        const detail = event?.detail;
        if (!detail) return;
        if (pane.yoked) {
          yokedValues.set(pane.id, detail.values?.[0]?.value ?? null);
          yokedMm = detail.mm ?? [];
          renderYokedLocation();
        } else {
          renderSingleLocation(pane, detail);
        }
      });
      contexts.push(context);
    }
  }

  async function attach() {
    if (destroyed) throw new Error('Viewer group has been destroyed.');
    try {
      for (const pane of panes) {
        await configurePane(pane);
      }
      for (const [a, b] of syncPairs) {
        const viewerA = viewers[a];
        const viewerB = viewers[b];
        if (viewerA && viewerB) {
          viewerA.broadcastTo?.([viewerB]);
          viewerB.broadcastTo?.([viewerA]);
        }
      }
      ready = true;
    } catch (error) {
      destroy();
      const errEl = resolveError();
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = `Visualization unavailable: ${error?.message || String(error)}`;
      }
      throw error;
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    ready = false;
    toolbarBinding?.dispose();
    for (const context of contexts.splice(0)) {
      try { context.dispose?.(); } catch { /* best-effort cleanup */ }
    }
    for (const viewer of Object.values(viewers)) {
      try { viewer.destroy?.(); } catch { /* best-effort cleanup */ }
    }
  }

  async function loadPane(id, volumes, { signal = null, hideEmpty = true } = {}) {
    const viewer = viewers[id];
    if (!viewer) throw new Error(`Unknown viewer pane "${id}".`);
    await viewer.loadVolumes(volumes);
    signal?.throwIfAborted?.();
    if (hideEmpty) {
      const empty = resolveEmpty();
      if (empty) empty.hidden = true;
    }
  }

  async function clearPane(id, { updateLocation = true } = {}) {
    const viewer = viewers[id];
    if (!viewer) return;
    if (yokedValues.has(id)) {
      yokedValues.set(id, null);
    }
    if (ready) {
      await viewer.removeAllVolumes?.();
    }
    if (updateLocation && yokedValues.has(id) && yokedMm.length) {
      renderYokedLocation();
    }
  }

  function syncPaneReadout(sourceId, targetId) {
    const source = viewers[sourceId];
    const target = viewers[targetId];
    if (!target) return false;
    if (
      source?.volumes?.length
      && typeof source.getCrosshairPos === 'function'
      && typeof target.setCrosshairPos === 'function'
    ) {
      const pos = source.getCrosshairPos();
      if (Array.isArray(pos) && pos.length === 3 && pos.every(Number.isFinite)) {
        source.createOnLocationChange?.();
        target.setCrosshairPos(pos);
        return true;
      }
    }
    if (typeof target.createOnLocationChange === 'function') {
      target.createOnLocationChange();
      return true;
    }
    return false;
  }

  function contrastTargets() {
    return panes.map((pane) => ({ id: pane.id, label: pane.label, nv: viewers[pane.id] }));
  }

  let viewersRegistered = false;
  function registerViewers(reg = registerViewer, makeAdapter = createNiivueAdapter) {
    if (viewersRegistered || !reg || !makeAdapter) return false;
    viewersRegistered = true;
    for (const [id, viewer] of Object.entries(viewers)) {
      reg(id, makeAdapter(viewer, {
        tabs: {
          list: () => viewIds.map((tab) => ({ id: tab, label: tab, active: tab === currentLayout })),
          select: (tab) => applyLayout(tab),
        },
      }));
    }
    return true;
  }

  if (registerViewer && createNiivueAdapter) {
    registerViewers(registerViewer, createNiivueAdapter);
  }

  return {
    viewers,
    contrastTargets,
    registerViewers,
    attach,
    isReady: () => ready,
    getLayout: () => currentLayout,
    applyLayout,
    loadPane,
    clearPane,
    syncPaneReadout,
    renderYokedLocation,
    destroy,
  };
}
