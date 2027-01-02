// Browser-only microscopy workspace shell, NiiVue controller, abortable module-worker runner,
// parameter form synchronization, and atomic Undo helpers.
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  applyLabelColormap,
  bindFileDrop,
  bindInfoTooltips,
  createExampleSelector,
  createResultList,
  ProgressManager,
} from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';

const byId = (id) => (typeof id === 'string' ? document.getElementById(id) : id);

/** Notify the shared page-drop / Undo layer of the files currently loaded in an input. */
export function syncInputFiles(inputIdOrEl, files) {
  const el = byId(inputIdOrEl);
  if (!el || typeof CustomEvent !== 'function') return;
  el.dispatchEvent(new CustomEvent('nd-files', {
    bubbles: true,
    detail: { files: Array.isArray(files) ? files : files ? [files] : [] },
  }));
}

/** Update a file slot's summary text and clear-button visibility. */
export function syncFileSlot({ file, filesElId, clearBtnId }) {
  const filesEl = byId(filesElId);
  const clearBtn = byId(clearBtnId);
  if (file) {
    if (filesEl) {
      filesEl.textContent = file.name;
      filesEl.hidden = false;
    }
    if (clearBtn) clearBtn.hidden = false;
  } else {
    if (filesEl) {
      filesEl.textContent = '';
      filesEl.hidden = true;
    }
    if (clearBtn) clearBtn.hidden = true;
  }
}

/**
 * Run one request in a fresh module Web Worker; aborting `signal` terminates the worker immediately.
 *
 * Supported message protocols:
 * - `'type'` (default): `{ type: 'progress', value/fraction/iteration, message/stage }`, `{ type: 'log', message }`,
 *   `{ type: 'error', message }`, or terminal result message.
 * - `'result'`: `{ progress }`, `{ error }`, `{ result }` (or `{ results }` when `resultKey: 'results'`).
 * - `'rpc'`: request `{ id, type, payload }`, responses matched by `id` with `{ id, progress, message }`
 *   or `{ id, ok, result, error }`.
 */
export function runWorker(workerFactory, message, {
  signal,
  transfer = [],
  onProgress,
  onLog,
  protocol = 'type',
  resultKey = 'result',
  jobId = null,
  errorMessage = 'The worker failed to start.',
  unreadableMessage = 'The worker returned an unreadable message.',
} = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = typeof workerFactory === 'function'
      ? workerFactory()
      : new Worker(workerFactory, { type: 'module' });
    const stop = () => {
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      stop();
      reject(signal?.reason ?? new DOMException('Cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.onerror = (event) => {
      event.preventDefault?.();
      stop();
      reject(new Error(event.message || errorMessage));
    };
    worker.onmessageerror = () => {
      stop();
      reject(new Error(unreadableMessage));
    };
    worker.onmessage = ({ data }) => {
      if (protocol === 'rpc') {
        if (jobId !== null && data.id !== jobId) return;
        if (data.progress !== undefined) {
          onProgress?.(data.progress, data.message);
          return;
        }
        stop();
        if (!data.ok) reject(new Error(data.error || 'Worker error'));
        else resolve(data.result);
        return;
      }
      if (protocol === 'result') {
        if (data.progress !== undefined) {
          onProgress?.(data.progress, data);
          return;
        }
        stop();
        if (data.error !== undefined) {
          const err = new Error(data.error);
          if (data.data !== undefined) err.data = data.data;
          reject(err);
        } else {
          resolve(data[resultKey]);
        }
        return;
      }
      if (data.type === 'progress') {
        onProgress?.(data);
        return;
      }
      if (data.type === 'log') {
        onLog?.(data.message);
        return;
      }
      stop();
      if (data.type === 'error') reject(new Error(data.message));
      else resolve(data);
    };
    worker.postMessage(message, transfer);
  });
}

/**
 * Schema-driven parameter form reader/writer (backed by an `automation.json` operation parameters map).
 */
export function createParamForm(paramSchema, { emptyAsNaN = false } = {}) {
  const paramIds = Object.keys(paramSchema ?? {});
  function defaults() {
    const out = {};
    for (const key of paramIds) out[key] = paramSchema[key].default;
    return out;
  }
  function read() {
    const out = {};
    for (const key of paramIds) {
      const el = byId(key);
      if (!el) continue;
      const spec = paramSchema[key];
      if (spec.type === 'boolean') {
        out[key] = Boolean(el.checked);
      } else if (spec.type === 'number' || spec.type === 'integer') {
        if (emptyAsNaN) {
          const raw = String(el.value ?? '').trim();
          out[key] = raw === '' ? Number.NaN : Number(raw);
        } else {
          const val = Number(el.value);
          out[key] = Number.isFinite(val) ? val : spec.default;
        }
      } else {
        out[key] = el.value;
      }
    }
    return out;
  }
  function apply(params) {
    const defs = defaults();
    for (const key of paramIds) {
      const el = byId(key);
      if (!el) continue;
      const v = params && key in params && params[key] !== undefined ? params[key] : defs[key];
      if (paramSchema[key].type === 'boolean') el.checked = Boolean(v);
      else el.value = v == null ? '' : String(v);
    }
  }
  return { paramIds, defaults, read, apply };
}

/** Forward `nd-example-status` events from `createExampleSelector({ footerStatus: true })` to `ProgressManager`. */
export function bindExampleStatusToProgress(exampleControl, progress) {
  exampleControl.addEventListener('nd-example-status', ({ detail }) => {
    if (detail.state === 'loading') {
      if (progress.isRunActive?.()) progress.setProgress(0, detail.message || 'Loading example…');
      else progress.begin(detail.message || 'Loading example…');
      progress.setCancellable(true);
    } else if (detail.state === 'cancelled') {
      progress.end(detail.message || 'Cancelled', { success: false });
      progress.setCancellable(false);
    } else if (detail.state === 'error') {
      progress.end(detail.message || 'Example failed to load.', { success: false });
      progress.setError(detail.message || 'Example failed to load.');
      progress.setCancellable(false);
    } else if (detail.state === 'ready') {
      progress.reset(detail.message || 'Example loaded.');
      progress.setCancellable(false);
    }
  });
}

/**
 * Atomic single-shot Undo controller with sidebar banner and footer status-bar Undo interception
 * (used by multi-input / preset-parameter apps like FRAP Kinetics and FLIM Phasor).
 */
export function createAtomicUndo({
  bannerId,
  messageId,
  buttonId,
  inputSectionId = 'inputSection',
  statusElId = 'status',
  progress,
  isLocked = () => false,
  onRestore,
}) {
  let snapshot = null;

  function show(message) {
    let banner = byId(bannerId);
    if (!banner) {
      banner = document.createElement('div');
      banner.id = bannerId;
      banner.className = 'nd-file-info';
      const span = document.createElement('span');
      span.id = messageId;
      const btn = document.createElement('button');
      btn.id = buttonId;
      btn.type = 'button';
      btn.className = 'nd-btn nd-btn-secondary nd-btn-sm';
      btn.textContent = 'Undo';
      btn.onclick = () => void restore();
      banner.append(span, ' ', btn);
      byId(inputSectionId)?.querySelector('.nd-section-content')?.append(banner);
    }
    const msgEl = byId(messageId);
    if (msgEl) msgEl.textContent = message;
    banner.hidden = false;
  }

  function hide() {
    const banner = byId(bannerId);
    if (banner) banner.hidden = true;
  }

  function capture(nextSnapshot, message = null) {
    snapshot = nextSnapshot;
    if (message) show(message);
  }

  function clear() {
    snapshot = null;
    hide();
  }

  async function restore() {
    if (!snapshot || isLocked()) return false;
    const snap = snapshot;
    snapshot = null;
    hide();
    await onRestore(snap);
    return true;
  }

  const statusEl = byId(statusElId);
  const onStatusClick = (event) => {
    const btn = event.target?.closest?.('button');
    if (btn && btn.textContent?.trim() === 'Undo') {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (isLocked()) return;
      if (snapshot) void restore();
      else progress?.reset('Nothing to undo');
    }
  };
  statusEl?.addEventListener('click', onStatusClick, true);

  return {
    get snapshot() {
      return snapshot;
    },
    capture,
    clear,
    show,
    hide,
    restore,
    destroy() {
      statusEl?.removeEventListener('click', onStatusClick, true);
    },
  };
}

/** Re-invoke `callback` on window resize and Neurodesk light/dark theme switches. */
export function watchResizeAndTheme(callback) {
  const onResize = () => callback();
  window.addEventListener('resize', onResize);
  const observer = new MutationObserver(() => callback());
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-neurodesk-theme'],
  });
  return () => {
    window.removeEventListener('resize', onResize);
    observer.disconnect();
  };
}

const THREE_D_VIEWS = new Set(['multiplanar', 'coronal', 'sagittal', 'render']);

/**
 * Lazy-attaching NiiVue controller tailored for microscopy images:
 * - disables radiological orientation text / 3D orientation cube and legend by default
 * - wires `locationChange` to `#location` (with optional custom `formatLocation`)
 * - manages 2D/3D layout tab visibility (`syncDimensionViews`) and `nd-view-change`
 * - manages label overlay display (`filled` / `outlines` / `image`) + `applyLabelColormap`
 * - serializes async `loadVolumes` updates through a monotonic queue
 */
export function createNiivueController({
  viewer,
  canvasId = 'gl1',
  toolbar = null,
  sliceTypes = null,
  initialLayout = null,
  emptyStateId = 'emptyState',
  locationId = 'location',
  crosshairWidth = null,
  hideRadiologicalAxes = true,
  formatLocation = (event) => event.detail?.string ?? '',
  onAttach = null,
  onLayoutChange = null,
}) {
  let layout = initialLayout;
  let attached = null;
  let viewQueue = Promise.resolve();
  let viewRevision = 0;

  function ready() {
    attached ??= viewer.attachTo(canvasId).then(async () => {
      if (layout !== null && layout !== undefined) viewer.sliceType = layout;
      viewer.isLegendVisible = false;
      if (crosshairWidth !== null) viewer.crosshairWidth = crosshairWidth;
      if (hideRadiologicalAxes) {
        viewer.isOrientationTextVisible = false;
        viewer.isOrientCubeVisible = false;
      }
      if (locationId) {
        viewer.createExtensionContext().on('locationChange', (event) => {
          const text = formatLocation(event);
          const el = byId(locationId);
          if (el && text !== undefined && text !== null) el.textContent = text;
        });
      }
      await onAttach?.(viewer);
      return viewer;
    });
    return attached;
  }

  function setLayout(viewId) {
    if (!sliceTypes) return;
    layout = sliceTypes[viewId] ?? initialLayout;
    onLayoutChange?.(layout, viewId);
    if (attached) {
      void attached.then(() => {
        viewer.sliceType = layout;
      });
    }
  }

  function syncDimensionViews(is3d) {
    if (toolbar?.viewTabs) {
      for (const tab of toolbar.viewTabs.querySelectorAll('.nd-view-tab')) {
        const only3d = THREE_D_VIEWS.has(tab.dataset.view);
        tab.hidden = only3d && !is3d;
        tab.disabled = only3d && !is3d;
      }
    }
    const viewId = is3d ? 'multiplanar' : 'axial';
    if (sliceTypes) layout = sliceTypes[viewId] ?? layout;
    toolbar?.setActive?.(viewId);
    if (attached) {
      void attached.then(() => {
        if (layout !== null && layout !== undefined) viewer.sliceType = layout;
        viewer.crosshairWidth = is3d ? 1 : 0;
      });
    }
    toolbar?.updateContrastLayout?.();
  }

  function enqueue(task) {
    const myRevision = ++viewRevision;
    const isCurrent = () => myRevision === viewRevision;
    const next = viewQueue.catch(() => {}).then(async () => {
      if (!isCurrent()) return { skipped: true, revision: myRevision };
      const value = await task(isCurrent);
      return { skipped: !isCurrent(), revision: myRevision, value };
    });
    viewQueue = next.catch(() => {});
    return next;
  }

  async function applyLabelDisplay(volumeIndex, { display = 'filled', opacity = 0.5 } = {}) {
    if (viewer.volumes.length <= volumeIndex) return;
    await viewer.setVolume(volumeIndex, {
      opacity: display === 'image' ? 0 : opacity,
      atlasOutline: display === 'outlines' ? 1 : 0,
    });
  }

  async function loadWithLabels(volumes, { labelIndex = 1, colormap = null, display = 'filled', opacity = 0.5 } = {}) {
    await ready();
    await viewer.loadVolumes(volumes);
    if (colormap && volumes.length > labelIndex) {
      await applyLabelColormap(viewer, labelIndex, colormap);
      await applyLabelDisplay(labelIndex, { display, opacity });
    }
    const empty = byId(emptyStateId);
    if (empty) empty.hidden = volumes.length > 0;
  }

  async function clear() {
    if (!attached) {
      const empty = byId(emptyStateId);
      if (empty) empty.hidden = false;
      return;
    }
    await ready();
    if (typeof viewer.removeAllVolumes === 'function') await viewer.removeAllVolumes();
    else await viewer.loadVolumes([]);
    const empty = byId(emptyStateId);
    if (empty) empty.hidden = false;
  }

  if (toolbar && sliceTypes) {
    toolbar.addEventListener('nd-view-change', ({ detail }) => setLayout(detail.value));
  }

  return {
    viewer,
    get attached() {
      return attached;
    },
    get layout() {
      return layout;
    },
    set layout(next) {
      layout = next;
    },
    ready,
    setLayout,
    syncDimensionViews,
    enqueue,
    applyLabelColormap: (volumeIndex, cmap, name) => applyLabelColormap(viewer, volumeIndex, cmap, name),
    applyLabelDisplay,
    loadWithLabels,
    clear,
  };
}

/**
 * Mount a standard Neurodesk microscopy workspace on top of `@neurodesk/webapp-components`.
 *
 * Callers construct `toolbar` (`createViewerToolbar`), `log` (`createConsole`), and `info`
 * (`createInfoDialog`) in their app entrypoint and pass them in, preserving per-app view tabs,
 * console channels, and the design-system source contract.
 */
export function mountMicroscopyWorkspace({
  app,
  workspace: mountedWorkspace = null,
  subtitle = '',
  toolbar,
  log,
  info,
  controls = '#controls',
  viewer = '#viewer',
  status: statusSelector = '#status',
  aboutBtnId = 'aboutBtn',
  aboutContentId = 'aboutContent',
  privacyBtnId = 'privacyBtn',
  privacyContentId = 'privacyContent',
  statusTextId = 'statusText',
  outputSectionId = 'outputSection',
  resultListId = 'resultList',
  cancelButtonId = 'cancelButton',
  exampleControlId = 'exampleControl',
  defaultStatusChannel = null,
  dualChannel = false,
  examples = null,
  exampleOptions = null,
  resultsOptions = null,
  setBusy: setBusyHook = null,
  onError = null,
  onCancel = null,
  onPageHide = null,
  primaryInputId = null,
  dropZoneId = null,
  onPrimaryFiles = null,
  onPrimaryClear = null,
}) {
  const hasAbout = Boolean(aboutBtnId && byId(aboutBtnId));
  const hasPrivacy = Boolean(privacyBtnId && byId(privacyBtnId));
  const controlsContract = {
    ...(hasAbout ? { about: `#${aboutBtnId}` } : {}),
    ...(hasPrivacy ? { privacy: `#${privacyBtnId}` } : {}),
  };

  const workspace = mountedWorkspace ?? mountImagingWorkspace({
    controls,
    viewer,
    status: statusSelector,
    title: app.title,
    ...(subtitle ? { subtitle } : {}),
    controlsContract,
  });

  const viewerEl = document.querySelector(viewer);
  if (viewerEl && toolbar) viewerEl.prepend(toolbar);
  if (viewerEl && log) viewerEl.append(log);

  const progress = new ProgressManager();
  bindInfoTooltips(document);

  if (info && hasAbout) {
    const aboutBtn = byId(aboutBtnId);
    const aboutContent = byId(aboutContentId);
    if (aboutBtn && aboutContent) {
      aboutBtn.onclick = () => info.open(`About ${app.title}`, aboutContent);
    }
  }
  if (info && hasPrivacy) {
    const privacyBtn = byId(privacyBtnId);
    const privacyContent = byId(privacyContentId) ?? byId('privacyTemplate');
    if (privacyBtn && privacyContent) {
      privacyBtn.onclick = () => info.open('Privacy', privacyContent);
    }
  }

  function status(message, errorOrOpts = false, explicitChannel = undefined) {
    const isObj = typeof errorOrOpts === 'object' && errorOrOpts !== null;
    const error = isObj ? Boolean(errorOrOpts.error) : Boolean(errorOrOpts);
    const warning = isObj ? Boolean(errorOrOpts.warning) : false;
    const channel = isObj ? (errorOrOpts.channel ?? defaultStatusChannel) : (explicitChannel ?? defaultStatusChannel);
    const statusEl = byId(statusTextId);
    if (statusEl) {
      statusEl.textContent = message;
      statusEl.classList.toggle('error', error);
    }
    const level = error ? 'error' : warning ? 'warning' : 'info';
    if (channel) log?.log(message, level, channel);
    else log?.log(message, level);
  }

  function technical(message, level = 'info') {
    if (dualChannel) log?.log(message, level, 'technical');
    else log?.log(message, level);
  }

  function analysisLog(message, level = 'info') {
    if (dualChannel) log?.log(message, level, 'analysis');
    else log?.log(message, level);
  }

  function report(error) {
    const cancelled = error?.name === 'AbortError';
    onError?.(error, { cancelled });
    if (dualChannel) {
      status(cancelled ? 'Cancelled' : error.message, !cancelled, cancelled ? 'technical' : 'analysis');
    } else {
      status(cancelled ? 'Cancelled' : error.message, !cancelled);
    }
  }

  let results = null;
  if (resultsOptions) {
    const element = resultsOptions.element ?? byId(resultListId);
    if (element) {
      results = createResultList({
        onDownload: (_stage, entry) => {
          const file = entry?.file;
          if (file) downloadFile(file);
        },
        ...resultsOptions,
        element,
      });
    }
  }

  let loading = null;
  let running = null;

  function setBusy(busy, opts) {
    if (results) results.inert = busy;
    exampleControl?.setDisabled?.(busy && !opts?.allowInputReplacement);
    setBusyHook?.(busy, opts);
  }

  function begin(message, signal, {
    kind = 'running',
    cancellable = undefined,
    allowInputReplacement = false,
    channel = dualChannel ? 'technical' : defaultStatusChannel,
    busyMessage = 'Wait for the current operation to finish, or cancel it.',
  } = {}) {
    if (loading || running) throw new Error(busyMessage);
    signal?.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (kind === 'loading') loading = controller;
    else running = controller;
    setBusy(true, { kind, allowInputReplacement });
    progress.begin(message, cancellable === undefined ? undefined : { cancellable: Boolean(cancellable) });
    status(message, false, channel);
    return {
      controller,
      signal: controller.signal,
      kind,
      release: () => signal?.removeEventListener('abort', abort),
    };
  }

  function finish(operation) {
    operation.release();
    if (operation.kind === 'loading' && loading === operation.controller) loading = null;
    if (operation.kind !== 'loading' && running === operation.controller) running = null;
    setBusy(false);
    progress.stopTimer();
    progress.setCancellable(false);
  }

  async function runOperation(message, signal, work, options = {}) {
    const op = begin(message, signal, options);
    try {
      return await work(op.signal, op);
    } catch (error) {
      if (options.resetOnError) progress.reset();
      throw error;
    } finally {
      finish(op);
    }
  }

  function clearOutputs(extraClear) {
    extraClear?.();
    results?.render();
    const section = byId(outputSectionId);
    if (section) section.open = false;
  }

  let exampleControl = null;
  if (examples && exampleOptions) {
    const container = byId(exampleControlId);
    if (container) {
      exampleControl = createExampleSelector({
        examples,
        ...(exampleOptions.footerStatus
          ? {}
          : { onStatus: (message, error) => status(message, error, dualChannel ? 'technical' : defaultStatusChannel) }),
        ...exampleOptions,
      });
      container.append(exampleControl);
    }
  }

  function importFiles(filesPromise) {
    exampleControl?.cancel();
    return Promise.resolve(filesPromise)
      .then((files) => onPrimaryFiles?.(Promise.resolve(files)))
      .catch(report);
  }

  if (primaryInputId && onPrimaryFiles) {
    const inputEl = byId(primaryInputId);
    if (inputEl) {
      inputEl.addEventListener('change', (event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = '';
        if (files.length) void importFiles(Promise.resolve(files));
        else onPrimaryClear?.();
      });
    }
    if (dropZoneId) {
      const dropZone = byId(dropZoneId);
      if (dropZone) bindFileDrop(dropZone, importFiles);
    }
  }

  function cancel() {
    exampleControl?.cancel();
    if (onCancel) {
      const handled = onCancel({ loading, running });
      if (handled === true) return;
    }
    loading?.abort();
    running?.abort();
  }

  const cancelBtn = byId(cancelButtonId);
  if (cancelBtn) cancelBtn.onclick = cancel;

  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    exampleControl?.destroy?.();
    onPageHide?.();
    loading?.abort();
    running?.abort();
  });

  return {
    workspace,
    toolbar,
    log,
    info,
    progress,
    results,
    exampleControl,
    get loading() {
      return loading;
    },
    get running() {
      return running;
    },
    get busy() {
      return Boolean(loading || running);
    },
    status,
    technical,
    analysisLog,
    report,
    setBusy,
    begin,
    finish,
    runOperation,
    clearOutputs,
    importFiles,
    cancel,
    syncInputFiles,
    runWorker,
  };
}
