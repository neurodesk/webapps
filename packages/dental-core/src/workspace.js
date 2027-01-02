// Shared workspace lifecycle, operation/abort controller, worker runner, file loaders,
// and archetype controllers (2D radiograph, 3D CBCT, 3D STL/IOS mesh) for dental webapps.

import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  bindFileDrop,
  bindFileInputDrop,
  bindInfoTooltips,
  createExampleSelector,
  createResultList,
  ProgressManager,
} from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { takeHandoff } from '@neurodesk/webapp-components/handoff';
import { decodeRadiographBytes, encodeRgbaToPng, readImageFileChecked, sha256Hex } from './raster.js';
import {
  assertNiftiFileSize,
  assertTotalInputSize,
  decodeNiftiVolume,
  selectSingleConvertedVolume,
} from './volume3d.js';
import { decodeMeshBytes } from './mesh3d.js';
import { createMeshViewer } from './meshViewer.js';
import { createRadiographViewer } from './viewer2d.js';
import { formatCalibrationBadge, isCalibrated, resolveCalibration } from './calibration.js';
import { blockCanvasInteractionWhileBusy, formatLandmarkLocation, populateSelect } from './landmarks.js';

let globalWorkerMessageId = 0;

/**
 * Create a compact secondary toolbar action button matching the Neurodesk vocabulary.
 */
export function makeToolbarButton(id, label, {
  title = '',
  disabled = false,
  pressed = null,
  doc = globalThis.document,
} = {}) {
  const btn = doc.createElement('button');
  btn.id = id;
  btn.type = 'button';
  btn.className = 'nd-btn nd-btn-secondary nd-btn-sm';
  btn.textContent = label;
  if (title) btn.title = title;
  if (disabled) btn.disabled = true;
  if (pressed !== null) btn.setAttribute('aria-pressed', String(Boolean(pressed)));
  return btn;
}

function makeAbortError(message = 'Cancelled') {
  return new DOMException(message, 'AbortError');
}

/**
 * Abortable `File.arrayBuffer()` wrapper.
 */
export function readArrayBufferAbortable(file, signal = null) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? makeAbortError());
    signal?.addEventListener('abort', onAbort, { once: true });
    file.arrayBuffer().then(
      (buffer) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(buffer);
      },
      (error) => {
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Execute a one-shot module Web Worker task with progress forwarding and abort termination.
 * Supports both `{ id, type: 'progress'|'error'|'result'|'done' }` and id-less workers.
 */
export function runInWorker(workerUrl, payload, {
  signal = null,
  onProgress = null,
  transfer = [],
  includeId = true,
  errorLabel = 'Worker failed.',
  extractResult = (data) => (data.result !== undefined ? data.result : data),
} = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { type: 'module' });
    const id = ++globalWorkerMessageId;
    const stop = () => {
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      stop();
      reject(signal?.reason ?? makeAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.onerror = (event) => {
      stop();
      reject(new Error(event.message || errorLabel));
    };
    worker.onmessage = ({ data }) => {
      if (includeId && data.id !== undefined && data.id !== id) return;
      if (data.type === 'progress') {
        onProgress?.(data.value ?? data.pct, data.message);
        return;
      }
      stop();
      if (data.type === 'error') {
        reject(new Error(data.message || errorLabel));
      } else {
        resolve(extractResult(data));
      }
    };
    const msg = includeId ? { id, ...payload } : payload;
    worker.postMessage(msg, transfer);
  });
}

/**
 * Offload PNG encoding of an RGBA Uint8ClampedArray/Uint8Array buffer to a worker
 * supporting `{ id, action: 'encodePng', rgbaBuffer, byteOffset, byteLength, width, height }`.
 */
export function encodePngInWorker(workerUrl, rgba, width, height, { signal = null } = {}) {
  const owned = rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength
    ? rgba
    : rgba.slice();
  return runInWorker(
    workerUrl,
    {
      action: 'encodePng',
      rgbaBuffer: owned.buffer,
      byteOffset: 0,
      byteLength: owned.byteLength,
      width,
      height,
    },
    {
      signal,
      transfer: [owned.buffer],
      errorLabel: 'The PNG encoder worker failed.',
      extractResult: (data) => new Uint8Array(data.pngBuffer),
    },
  );
}

/**
 * Manage a persistent module Web Worker (e.g. ONNX inference sessions kept warm across runs).
 * Terminates and recreates the worker on abort or fatal error.
 */
export function createPersistentWorker(workerUrl, { errorLabel = 'Worker failed.' } = {}) {
  let worker = null;
  let activeCancel = null;

  function reset() {
    if (worker) {
      worker.terminate();
      worker = null;
    }
  }

  function abort() {
    activeCancel?.();
  }

  function run(payload, { signal = null, onProgress = null, transfer = [], onLog = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? makeAbortError());
        return;
      }
      if (!worker) {
        worker = new Worker(workerUrl, { type: 'module' });
      }
      const w = worker;
      const detach = () => {
        signal?.removeEventListener('abort', onAbort);
        w.onmessage = null;
        w.onerror = null;
        if (activeCancel === onAbort) activeCancel = null;
      };
      const onAbort = () => {
        detach();
        reset();
        reject(signal?.reason ?? makeAbortError());
      };
      activeCancel = onAbort;
      signal?.addEventListener('abort', onAbort, { once: true });

      w.onmessage = ({ data }) => {
        if (data.type === 'progress') {
          onProgress?.(data.value ?? data.pct, data.message);
        } else if (data.type === 'log') {
          onLog?.(data.message, data.level);
        } else if (data.type === 'done' || data.type === 'result') {
          detach();
          resolve(data.result !== undefined ? data.result : data);
        } else if (data.type === 'error') {
          detach();
          reject(new Error(data.message || errorLabel));
        }
      };
      w.onerror = (event) => {
        detach();
        reset();
        reject(new Error(event.message || errorLabel));
      };
      w.postMessage(payload, transfer);
    });
  }

  return { run, abort, reset, destroy: () => { abort(); reset(); } };
}

/**
 * Decode a single 2D radiograph file with size bounds, abort checks, and optional SHA-256.
 */
export async function loadRadiographFile(file, { signal = null, computeSha256 = true } = {}) {
  signal?.throwIfAborted();
  if (!file || !file.size) {
    throw new Error(`${file?.name || 'Selected file'} is empty.`);
  }
  const bytes = await readImageFileChecked(file);
  signal?.throwIfAborted();
  const decoded = await decodeRadiographBytes(bytes, file.name);
  signal?.throwIfAborted();
  const sha256 = computeSha256 ? await sha256Hex(bytes) : '';
  signal?.throwIfAborted();
  return {
    file,
    bytes,
    sha256,
    ...decoded,
    format: decoded.meta?.format || 'image',
  };
}

/**
 * Load a single 3D CBCT NIfTI file or convert a single DICOM series via `readImageFiles`.
 * Enforces safety size budgets before reading/converting and handles scout/localizer filtering.
 */
export async function loadCbctVolume(files, {
  readImageFiles,
  signal = null,
  onStatus = null,
  onProgress = null,
  onLog = null,
  decode = true,
  computeSha256 = true,
  emptyMessage = 'Choose a 3D CBCT NIfTI volume or a single DICOM series.',
} = {}) {
  const list = Array.from(files || []);
  if (!list.length) {
    throw new Error(emptyMessage);
  }
  signal?.throwIfAborted();

  const isSingleNifti = list.length === 1 && /\.nii(\.gz)?$/i.test(list[0].name);
  let niftiFile;
  let seriesWarning = null;

  if (isSingleNifti) {
    assertNiftiFileSize(list[0]);
    niftiFile = list[0];
  } else {
    assertTotalInputSize(list);
    if (list.every((f) => !f.size)) {
      throw new Error('Selected files are empty.');
    }
    const hasNonNifti = list.some((f) => !/\.nii(\.gz)?$/i.test(f.name));
    if (hasNonNifti) {
      onProgress?.(0.1, 'Converting DICOM series to NIfTI-1…');
      onStatus?.('Converting DICOM series via dcm2niix…');
      onLog?.(`Converting ${list.length} input file(s) via dcm2niix…`);
    }
    if (typeof readImageFiles !== 'function') {
      throw new Error('DICOM conversion requires readImageFiles.');
    }
    const converted = await readImageFiles(list, { signal });
    signal?.throwIfAborted();
    const selected = await selectSingleConvertedVolume(converted);
    niftiFile = selected.file;
    seriesWarning = selected.warning || null;
    assertNiftiFileSize(niftiFile);
  }

  const buffer = await readArrayBufferAbortable(niftiFile, signal);
  signal?.throwIfAborted();
  const bytes = new Uint8Array(buffer);
  const sha256 = computeSha256 ? await sha256Hex(bytes) : '';
  signal?.throwIfAborted();

  let vol = null;
  if (decode) {
    vol = await decodeNiftiVolume(bytes, { signal });
    signal?.throwIfAborted();
    if (seriesWarning) {
      vol.warnings = [seriesWarning, ...(vol.warnings || [])];
    }
  }

  return {
    file: niftiFile,
    bytes,
    name: niftiFile.name,
    sha256,
    vol,
    seriesWarning,
    meta: {
      name: niftiFile.name,
      sha256,
      size: bytes.byteLength,
      ...(vol ? { dims: vol.dims, spacing: vol.spacing } : {}),
    },
  };
}

/**
 * Load and decode a 3D STL/PLY/OBJ intraoral surface mesh with abort & SHA-256 support.
 */
export async function loadMeshFile(file, { signal = null, computeSha256 = true, roleLabel = 'mesh' } = {}) {
  signal?.throwIfAborted();
  if (!file || !file.size) {
    throw new Error(`Choose a nonempty ${roleLabel} STL, PLY, or OBJ mesh.`);
  }
  const buffer = await readArrayBufferAbortable(file, signal);
  signal?.throwIfAborted();
  const bytes = new Uint8Array(buffer);
  const mesh = decodeMeshBytes(bytes, file.name);
  const sha256 = computeSha256 ? await sha256Hex(bytes) : '';
  signal?.throwIfAborted();
  return { file, bytes, mesh, sha256 };
}

/**
 * Shared CBCT-to-Ceph projection handoff receiver used by 2D lateral/PA cephalometry apps.
 */
export async function receiveCbctCephProjection({
  expectedView = 'lateral',
  isBusy,
  hasInput,
  loadFiles,
  getInput,
  onApplyScale,
  onStatus,
} = {}) {
  const transfer = await takeHandoff();
  if (!transfer || hasInput() || isBusy()) return false;
  if (transfer.source?.app !== 'cbct-ceph') {
    await loadFiles(transfer.files);
    return true;
  }
  const [file, metadata] = transfer.files;
  const scale = JSON.parse(await metadata.text());
  const isPaExpected = expectedView === 'pa';
  if (
    !Number.isFinite(scale.midplaneMmPerPx)
    || scale.midplaneMmPerPx <= 0
    || (scale.view === 'pa') !== isPaExpected
  ) {
    throw new Error('Check the projection and midplane scale.');
  }
  if (hasInput() || isBusy()) return false;
  await loadFiles([file]);
  const loaded = getInput();
  if (loaded?.file !== file) return false;
  if (loaded.width !== scale.width || loaded.height !== scale.height) {
    throw new Error('Projection size differs from its calibration.');
  }
  const pixelsPerMm = 1 / scale.midplaneMmPerPx;
  onApplyScale?.({ file, scale, pixelsPerMm });
  onStatus?.('CBCT projection loaded. Verify the midplane scale and place landmarks.');
  return true;
}

/**
 * Mount and coordinate a standard Neurodesk dental imaging workspace:
 * shell layout, toolbar, console, About/Privacy dialogs, ProgressManager,
 * status/error reporting, abortable operations, file input sync, example selector,
 * result list, view-mode switching, form binding, automation, and pagehide cleanup.
 */
export function mountDentalWorkspace({
  app,
  subtitle = '',
  toolbar,
  log,
  info,
  workspace: providedWorkspace = null,
  doc = globalThis.document,
  controls = '#controls',
  viewer = '#viewer',
  statusSelector = '#status',
  aboutBtnId = 'aboutBtn',
  privacyBtnId = 'privacyBtn',
  aboutContentId = 'aboutContent',
  privacyContentId = 'privacyContent',
  statusTextId = 'statusText',
  cancelButtonId = 'cancelButton',
  canvasId = 'canvas',
  reportId = null,
  emptyStateId = 'emptyState',
  outputSectionId = 'outputSection',
  resultListId = 'resultList',
  exampleControlId = null,
  advancedSectionId = 'advancedSettings',
  advancedFields = null,
  SettingsError = null,
  defaultView = 'overlay',
  reportViewId = 'report',
  reportEmptyMessage = null,
  channels = false,
  examples = null,
  onLoadExample = null,
  resultViewForStage = null,
  canSwitchView = null,
  onViewChange = null,
  onBusyChange = null,
  onClearRun = null,
  onCancel = null,
} = {}) {
  const $ = (id) => doc.getElementById(id);
  const viewerEl = doc.querySelector(viewer);
  const resolvedReportId = reportId || ($('report') ? 'report' : 'reportView');
  const resolvedExampleControlId = exampleControlId || ($('exampleControl') ? 'exampleControl' : 'exampleSlot');
  const advancedSet = advancedFields instanceof Set ? advancedFields : new Set(advancedFields || []);
  const defaultChannel = channels ? 'analysis' : undefined;
  const technicalChannel = channels ? 'technical' : undefined;

  const workspace = providedWorkspace || mountImagingWorkspace({
    document: doc,
    controls,
    viewer,
    status: statusSelector,
    title: app.title,
    subtitle,
    controlsContract: { about: `#${aboutBtnId}`, privacy: `#${privacyBtnId}` },
  });

  if (toolbar && viewerEl) viewerEl.prepend(toolbar);
  if (log && viewerEl) viewerEl.append(log);

  const progress = new ProgressManager();
  bindInfoTooltips(doc);

  const aboutBtn = $(aboutBtnId);
  if (aboutBtn && info) {
    aboutBtn.onclick = () => info.open(`About ${app.title}`, $(aboutContentId));
  }
  const privacyBtn = $(privacyBtnId);
  if (privacyBtn && info) {
    privacyBtn.onclick = () => info.open('Privacy', $(privacyContentId));
  }

  let activeView = defaultView;
  let run = null;
  let loading = null;
  let running = null;
  const destroyCallbacks = [];

  function isLoading() {
    return Boolean(loading);
  }

  function isRunning() {
    return Boolean(running);
  }

  function isBusy() {
    return Boolean(loading || running);
  }

  function status(message, error = false, channel = defaultChannel) {
    const el = $(statusTextId);
    if (el) {
      el.textContent = message;
      el.classList.toggle('error', Boolean(error));
    }
    if (log) {
      if (channel !== undefined) log.log(message, error ? 'error' : 'info', channel);
      else log.log(message, error ? 'error' : 'info');
    }
  }

  function logLine(message, level = 'info', channel = defaultChannel) {
    if (!log) return;
    if (channel !== undefined) log.log(message, level, channel);
    else log.log(message, level);
  }

  function reportError(error) {
    if (SettingsError && error instanceof SettingsError) {
      if (advancedSet.has(error.field)) {
        const adv = $(advancedSectionId);
        if (adv) adv.open = true;
      }
      $(error.field)?.focus?.();
    }
    const isAbort = error?.name === 'AbortError';
    status(isAbort ? 'Cancelled' : (error?.message || String(error)), !isAbort);
  }

  function syncTabDisabled(viewId, disabled) {
    const tab = toolbar?.viewTabs?.querySelector(`[data-view="${viewId}"]`);
    if (tab) tab.disabled = Boolean(disabled);
  }

  function setView(viewId) {
    activeView = viewId;
    toolbar?.setActive?.(viewId);
    const showReport = viewId === reportViewId && Boolean(run);
    const reportEl = $(resolvedReportId);
    const canvasEl = $(canvasId);
    if (reportEl) reportEl.hidden = !showReport;
    if (canvasEl) canvasEl.hidden = showReport;
    onViewChange?.(viewId, { showReport, hasRun: Boolean(run) });
  }

  toolbar?.addEventListener('nd-view-change', ({ detail }) => {
    const next = detail.value;
    if (next === reportViewId && !run) {
      if (reportEmptyMessage) status(reportEmptyMessage);
      toolbar.setActive(activeView);
      return;
    }
    if (canSwitchView && !canSwitchView(next)) {
      toolbar.setActive(activeView);
      return;
    }
    setView(next);
  });

  const results = createResultList({
    element: $(resultListId),
    onView: (stage) => {
      if (!run) return;
      const targetView = typeof resultViewForStage === 'function'
        ? resultViewForStage(stage, run)
        : (stage === 'annotated' || stage === 'snapshot' ? defaultView : reportViewId);
      setView(targetView);
    },
    onDownload: (_stage, item) => downloadFile(item.file),
  });

  function clearRun({ resetView = true } = {}) {
    run = null;
    results.render();
    const outSec = $(outputSectionId);
    if (outSec) outSec.open = false;
    $(resolvedReportId)?.replaceChildren();
    onClearRun?.({ resetView });
    if (resetView || activeView === reportViewId) {
      setView(defaultView);
    }
  }

  function clearStaleRun() {
    if (!run) return;
    clearRun({ resetView: false });
  }

  function publishRun(runData, {
    files = null,
    provenance = null,
    renderReport = null,
    statusMessage = '',
    analysisLog = null,
    warnings = null,
    technicalLog = null,
    openOutput = true,
  } = {}) {
    run = runData;
    const reportEl = $(resolvedReportId);
    if (renderReport && reportEl) {
      renderReport(reportEl, runData);
    }
    if (files) {
      results.render(files);
    }
    if (openOutput) {
      const outSec = $(outputSectionId);
      if (outSec) outSec.open = true;
    }
    if (analysisLog) logLine(analysisLog, 'info', defaultChannel);
    for (const warningMsg of warnings || []) {
      logLine(warningMsg, 'warning', defaultChannel);
    }
    if (technicalLog) logLine(technicalLog, 'info', technicalChannel);
    if (statusMessage) {
      progress.end(statusMessage);
      status(statusMessage);
    }
    return {
      artifacts: files
        ? Object.entries(files).map(([role, { file }]) => ({ role, file }))
        : [],
      provenance: provenance ?? runData?.record ?? null,
    };
  }

  function beginOperation(kind, message, signal = null, { allowConcurrent = false, cancellable = true } = {}) {
    if (!allowConcurrent && isBusy()) {
      throw new Error('Wait for the current operation to finish, or cancel it.');
    }
    signal?.throwIfAborted();
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });

    if (kind === 'load') loading = controller;
    else running = controller;

    results.inert = isBusy();
    exampleControl?.setDisabled?.(isBusy());
    onBusyChange?.(isBusy());

    progress.begin(message);
    if (cancellable) progress.setCancellable(true);
    status(message, false, technicalChannel);

    return {
      kind,
      controller,
      signal: controller.signal,
      release: () => signal?.removeEventListener('abort', onAbort),
    };
  }

  function finishOperation(operation) {
    if (!operation) return;
    operation.release();
    if (operation.kind === 'load' && loading === operation.controller) loading = null;
    if (operation.kind === 'run' && running === operation.controller) running = null;
    progress.stopTimer();
    progress.setCancellable(false);
    results.inert = isBusy();
    exampleControl?.setDisabled?.(isBusy());
    onBusyChange?.(isBusy());
  }

  function syncCommittedFiles(inputElOrId, files, { cancelPending = false } = {}) {
    const el = typeof inputElOrId === 'string' ? $(inputElOrId) : inputElOrId;
    if (!el) return;
    const list = Array.isArray(files) ? files : (files ? [files] : []);
    el.dispatchEvent(
      new CustomEvent('nd-files', {
        bubbles: true,
        detail: {
          files: list,
          ...(cancelPending ? { cancelPending: true } : {}),
        },
      }),
    );
  }

  function setFileInfo(infoElOrId, dropZoneOrId, text, { hasFiles = Boolean(text) } = {}) {
    const infoEl = typeof infoElOrId === 'string' ? $(infoElOrId) : infoElOrId;
    const dropEl = typeof dropZoneOrId === 'string' ? $(dropZoneOrId) : dropZoneOrId;
    if (infoEl) {
      infoEl.hidden = !hasFiles;
      infoEl.textContent = text || '';
    }
    if (dropEl) {
      dropEl.classList.toggle('has-files', hasFiles);
    }
  }

  function setEmptyStateHidden(hidden) {
    const el = $(emptyStateId);
    if (el) el.hidden = Boolean(hidden);
  }

  let exampleControl = null;
  if (examples && onLoadExample) {
    const mountPoint = $(resolvedExampleControlId);
    exampleControl = createExampleSelector({
      examples,
      onStatus: (message, error) => status(message, error, technicalChannel),
      onLoad: onLoadExample,
    });
    mountPoint?.append(exampleControl);
  }

  function cancelAll() {
    exampleControl?.cancel?.();
    loading?.abort();
    running?.abort();
    onCancel?.();
  }

  const cancelBtn = $(cancelButtonId);
  if (cancelBtn) {
    cancelBtn.onclick = cancelAll;
  }

  function bindFileInput(inputElOrId, onFiles, {
    dropZone = null,
    useInputDrop = false,
    cancelExample = true,
    allowEmpty = false,
    onDropError = (err) => reportError(err),
  } = {}) {
    const el = typeof inputElOrId === 'string' ? $(inputElOrId) : inputElOrId;
    if (!el) return () => {};
    const handleChange = (event) => {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      if (!files.length && !allowEmpty) return;
      if (cancelExample && !isBusy()) exampleControl?.cancel?.();
      void Promise.resolve(onFiles(files)).catch(onDropError);
    };
    el.addEventListener('change', handleChange);

    let dropBinding = null;
    if (useInputDrop) {
      dropBinding = bindFileInputDrop(el, onDropError);
    } else if (dropZone) {
      const zoneEl = typeof dropZone === 'string' ? $(dropZone) : dropZone;
      if (zoneEl) {
        dropBinding = bindFileDrop(zoneEl, (filesPromise) => {
          if (cancelExample && !isBusy()) exampleControl?.cancel?.();
          return Promise.resolve(filesPromise)
            .then((files) => (files?.length ? onFiles(files) : null))
            .catch(onDropError);
        });
      }
    }

    const cleanup = () => {
      el.removeEventListener('change', handleChange);
      dropBinding?.destroy?.();
    };
    destroyCallbacks.push(cleanup);
    return cleanup;
  }

  function readFormValues(specs) {
    const out = {};
    for (const spec of specs) {
      const key = typeof spec === 'string' ? spec : spec.key;
      const id = typeof spec === 'string' ? spec : (spec.id || spec.key);
      const type = typeof spec === 'string' ? 'string' : (spec.type || 'string');
      const el = $(id);
      if (!el) continue;
      if (type === 'boolean') out[key] = Boolean(el.checked);
      else if (type === 'number') out[key] = Number(el.value);
      else out[key] = el.value;
    }
    return out;
  }

  function applyFormValues(specs, values) {
    if (!values) return;
    for (const spec of specs) {
      const key = typeof spec === 'string' ? spec : spec.key;
      const id = typeof spec === 'string' ? spec : (spec.id || spec.key);
      const type = typeof spec === 'string' ? 'string' : (spec.type || 'string');
      if (values[key] === undefined || values[key] === null) continue;
      const el = $(id);
      if (!el) continue;
      if (type === 'boolean') el.checked = Boolean(values[key]);
      else el.value = String(values[key]);
    }
  }

  function bindSettingsClearOnChange(ids, onChange = null) {
    for (const id of ids) {
      const el = $(id);
      if (!el) continue;
      el.addEventListener('change', () => {
        clearStaleRun();
        onChange?.(id, el);
      });
    }
  }

  function registerAutomation(operations, extra = null) {
    return registerAppAutomation({ app: app.id, ...(extra || {}), operations });
  }

  function abortLoading(reason) {
    if (!loading) return;
    const prev = loading;
    loading = null;
    prev.abort(reason);
  }

  function onDestroy(fn) {
    if (typeof fn === 'function') destroyCallbacks.push(fn);
  }

  function destroy() {
    exampleControl?.destroy?.();
    loading?.abort();
    running?.abort();
    while (destroyCallbacks.length) {
      const fn = destroyCallbacks.pop();
      try { fn(); } catch { /* noop */ }
    }
  }

  const win = doc.defaultView || globalThis;
  if (typeof win?.addEventListener === 'function') {
    win.addEventListener('pagehide', destroy, { once: true });
  }

  return {
    $,
    workspace,
    toolbar,
    log,
    info,
    progress,
    results,
    exampleControl,
    defaultChannel,
    technicalChannel,
    status,
    logLine,
    reportError,
    isBusy,
    isLoading,
    isRunning,
    beginOperation,
    finishOperation,
    abortLoading,
    cancelAll,
    syncCommittedFiles,
    bindFileInput,
    setFileInfo,
    setEmptyStateHidden,
    getView: () => activeView,
    setView,
    syncTabDisabled,
    getRun: () => run,
    setRun: (nextRun) => { run = nextRun; },
    clearRun,
    clearStaleRun,
    publishRun,
    readFormValues,
    applyFormValues,
    bindSettingsClearOnChange,
    registerAutomation,
    onDestroy,
    destroy,
    exports: (extra = null) => Object.freeze({ workspace, toolbar, log, info, results, ...(extra || {}) }),
  };
}

/**
 * Shared 2D radiograph viewer + landmark + 2-point calibration ruler controller
 * built on top of `mountDentalWorkspace` and `createRadiographViewer`.
 */
export function createRadiographController(ws, {
  canvasId = 'canvas',
  locationId = 'location',
  activeLandmarkSelectId = 'activeLandmark',
  invertCheckboxId = 'invertRadiograph',
  resetViewBtnId = 'resetViewBtn',
  resetLandmarksBtnId = 'resetLandmarksBtn',
  placeRulerBtnId = 'placeRulerBtn',
  clearRulerBtnId = 'clearRulerBtn',
  pixelsPerMmId = 'pixelsPerMm',
  knownMmId = 'knownMm',
  landmarkDefs = [],
  landmarkIds = null,
  initialActiveId = null,
  getInput = () => null,
  getViewerLandmarks,
  getViewerOverlays,
  onLandmarkMoved = null,
  onResetLandmarks = null,
  onControlsSync = null,
  resolveCalibrationFn = resolveCalibration,
  workerUrl = null,
} = {}) {
  const { $ } = ws;
  const canvas = $(canvasId);
  const ids = landmarkIds || landmarkDefs.map((d) => d.id);
  const activeSelect = $(activeLandmarkSelectId);

  if (activeSelect && landmarkDefs.length) {
    populateSelect(activeSelect, landmarkDefs, {
      getValue: (d) => d.id,
      getLabel: (d) => d.selectLabel || `${d.id} — ${d.name}`,
      selectedValue: initialActiveId || ids[0],
    });
  }

  let landmarks = {};
  let placedLandmarks = new Set();
  let activeLandmarkId = initialActiveId || ids[0] || null;
  let rulerP1 = null;
  let rulerP2 = null;
  let rulerPlacementStep = null;

  const unblockCanvas = blockCanvasInteractionWhileBusy(canvas, ws.isBusy);
  ws.onDestroy(unblockCanvas);

  function updateLocation(id, pt) {
    const loc = $(locationId);
    if (loc && pt) loc.textContent = formatLandmarkLocation(id, pt);
  }

  function updateRulerCalibrationDisplay() {
    if (!rulerP1 || !rulerP2 || !knownMmId || !pixelsPerMmId) return;
    const knownMm = Number($(knownMmId)?.value);
    if (!Number.isFinite(knownMm) || knownMm <= 0) return;
    try {
      const cal = resolveCalibrationFn({
        rulerP1,
        rulerP2,
        knownMm,
        dicomCalibration: getInput()?.calibration ?? null,
      });
      if (isCalibrated(cal)) {
        const pxEl = $(pixelsPerMmId);
        if (pxEl) pxEl.value = cal.pixelsPerMm.toFixed(3);
        ws.status(
          `Ruler calibrated: ${knownMm} mm → ${cal.pixelsPerMm.toFixed(2)} px/mm`,
          false,
          ws.technicalChannel,
        );
      }
    } catch (error) {
      ws.status(error.message, true, ws.technicalChannel);
    }
  }

  function handlePointUpdate(id, pt) {
    if (ws.isBusy()) return;
    if (id === 'R1') {
      rulerP1 = { x: pt.x, y: pt.y };
      ws.clearStaleRun();
      updateRulerCalibrationDisplay();
      updateLocation('R1', rulerP1);
      return;
    }
    if (id === 'R2') {
      rulerP2 = { x: pt.x, y: pt.y };
      ws.clearStaleRun();
      updateRulerCalibrationDisplay();
      updateLocation('R2', rulerP2);
      return;
    }
    if (ids.includes(id)) {
      landmarks[id] = { x: pt.x, y: pt.y };
      placedLandmarks.add(id);
      activeLandmarkId = id;
      if (activeSelect) activeSelect.value = id;
      ws.clearStaleRun();
      updateLocation(id, pt);
      onLandmarkMoved?.(id, landmarks[id]);
    }
  }

  const viewer = createRadiographViewer(canvas, {
    getLandmarks: () => {
      if (!getInput() || ws.getView() === 'original') return [];
      return getViewerLandmarks({
        landmarks,
        placedLandmarks,
        rulerP1,
        rulerP2,
        rulerPlacementStep,
        input: getInput(),
      });
    },
    getOverlays: () => {
      if (!getInput() || ws.getView() === 'original') return [];
      return getViewerOverlays({
        landmarks,
        placedLandmarks,
        rulerP1,
        rulerP2,
        rulerPlacementStep,
        knownMm: Number($(knownMmId)?.value) || 0,
        input: getInput(),
      });
    },
    getActiveLandmarkId: () => {
      if (ws.isBusy()) return null;
      return rulerPlacementStep || activeLandmarkId;
    },
    onSelectLandmark: (id) => {
      if (ws.isBusy()) return;
      if (ids.includes(id)) {
        activeLandmarkId = id;
        if (activeSelect) activeSelect.value = id;
        updateLocation(id, landmarks[id]);
      }
    },
    onMoveLandmark: (id, pt) => {
      if (!ws.isBusy()) handlePointUpdate(id, pt);
    },
    onPlacePoint: (id, pt) => {
      if (ws.isBusy()) return;
      if (rulerPlacementStep === 'R1') {
        rulerP1 = { x: pt.x, y: pt.y };
        rulerP2 = null;
        rulerPlacementStep = 'R2';
        ws.clearStaleRun();
        ws.status('Ruler R1 placed — click end point (R2) on the calibration bar', false, ws.technicalChannel);
        onControlsSync?.();
        return;
      }
      if (rulerPlacementStep === 'R2') {
        rulerP2 = { x: pt.x, y: pt.y };
        rulerPlacementStep = null;
        ws.clearStaleRun();
        updateRulerCalibrationDisplay();
        onControlsSync?.();
        return;
      }
      handlePointUpdate(id, pt);
    },
    onHover: ({ x, y, intensity }) => {
      if (!getInput()) return;
      const valStr = Number.isFinite(intensity) ? ` · I ${intensity.toFixed(0)}` : '';
      const activePt = landmarks[activeLandmarkId];
      const activeStr = activePt
        ? ` · Active ${activeLandmarkId} (${activePt.x.toFixed(1)}, ${activePt.y.toFixed(1)})`
        : '';
      const loc = $(locationId);
      if (loc) loc.textContent = `x ${x.toFixed(1)} · y ${y.toFixed(1)} px${valStr}${activeStr}`;
    },
  });
  ws.onDestroy(() => viewer.destroy());

  activeSelect?.addEventListener('change', () => {
    activeLandmarkId = activeSelect.value;
    rulerPlacementStep = null;
    updateLocation(activeLandmarkId, landmarks[activeLandmarkId]);
    viewer.render();
  });

  $(invertCheckboxId)?.addEventListener('change', (e) => {
    viewer.setWindowLevel({ inverted: Boolean(e.target.checked) });
  });

  $(resetViewBtnId)?.addEventListener('click', () => viewer.resetView());

  $(resetLandmarksBtnId)?.addEventListener('click', () => {
    if (!getInput()) return;
    onResetLandmarks?.();
    ws.clearStaleRun();
    viewer.render();
    onControlsSync?.();
    ws.status('Landmarks reset to initial positions', false, ws.defaultChannel);
  });

  $(placeRulerBtnId)?.addEventListener('click', () => {
    if (!getInput()) return;
    rulerPlacementStep = 'R1';
    ws.setView('overlay');
    ws.status('Click start point (R1) on the calibration ruler bar', false, ws.technicalChannel);
    onControlsSync?.();
  });

  $(clearRulerBtnId)?.addEventListener('click', () => {
    rulerP1 = null;
    rulerP2 = null;
    rulerPlacementStep = null;
    ws.clearStaleRun();
    viewer.render();
    onControlsSync?.();
    ws.status('2-point ruler cleared', false, ws.technicalChannel);
  });

  function handlePixelsPerMmChange() {
    ws.clearStaleRun();
    if (rulerP1 || rulerP2) {
      rulerP1 = null;
      rulerP2 = null;
      rulerPlacementStep = null;
      viewer.render();
      onControlsSync?.();
    }
  }

  if (pixelsPerMmId && $(pixelsPerMmId)) {
    $(pixelsPerMmId).addEventListener('input', handlePixelsPerMmChange);
    $(pixelsPerMmId).addEventListener('change', handlePixelsPerMmChange);
  }

  function handleKnownMmChange() {
    ws.clearStaleRun();
    if (rulerP1 && rulerP2) {
      updateRulerCalibrationDisplay();
      viewer.render();
    }
  }

  if (knownMmId && $(knownMmId)) {
    $(knownMmId).addEventListener('input', handleKnownMmChange);
    $(knownMmId).addEventListener('change', handleKnownMmChange);
  }

  async function captureAnnotatedPngBytes(snapshotLandmarks, snapshotOverlays, { signal = null } = {}) {
    const annotatedCanvas = viewer.exportAnnotatedCanvas({
      landmarks: snapshotLandmarks,
      overlays: snapshotOverlays,
    });
    if (!annotatedCanvas) return new Uint8Array();
    const ctx = annotatedCanvas.getContext('2d');
    const imgData = ctx.getImageData(0, 0, annotatedCanvas.width, annotatedCanvas.height);
    if (workerUrl) {
      return encodePngInWorker(workerUrl, imgData.data, annotatedCanvas.width, annotatedCanvas.height, { signal });
    }
    return encodeRgbaToPng(imgData.data, annotatedCanvas.width, annotatedCanvas.height);
  }

  return {
    viewer,
    getLandmarks: () => landmarks,
    setLandmarks: (next, placed = null) => {
      landmarks = next || {};
      if (placed !== null) placedLandmarks = placed instanceof Set ? placed : new Set(placed);
    },
    getPlacedLandmarks: () => placedLandmarks,
    setPlacedLandmarks: (set) => { placedLandmarks = set instanceof Set ? set : new Set(set); },
    getActiveLandmarkId: () => activeLandmarkId,
    setActiveLandmarkId: (id) => {
      activeLandmarkId = id;
      if (activeSelect && id) activeSelect.value = id;
    },
    getRuler: () => ({ rulerP1, rulerP2, rulerPlacementStep }),
    setRuler: ({ p1 = null, p2 = null, step = null } = {}) => {
      rulerP1 = p1 ? { ...p1 } : null;
      rulerP2 = p2 ? { ...p2 } : null;
      rulerPlacementStep = step;
    },
    applyLandmarkOverrides: (overrides) => {
      if (!overrides) return;
      for (const [id, pt] of Object.entries(overrides)) {
        landmarks[id] = { x: pt.x, y: pt.y };
        placedLandmarks.add(id);
      }
    },
    handlePixelsPerMmChange,
    updateRulerCalibrationDisplay,
    captureAnnotatedPngBytes,
    formatCalibrationBadge,
    hasActiveRuler: () => Boolean(rulerP1 || rulerP2 || rulerPlacementStep),
  };
}

/**
 * Shared 3D STL/PLY/OBJ single or dual mesh slot loader + `createMeshViewer` controller.
 */
export function createMeshWorkspaceController(ws, {
  canvasId = 'canvas',
  slots = [], // [{ role, inputId, infoId, dropZoneId, label }]
  viewPreset = 'occlusal',
  viewPresetSelectId = null,
  viewerOptions = {},
  onSlotLoaded = null,
  onStateChange = null,
} = {}) {
  const { $ } = ws;
  const states = {};
  const loadSeqs = {};
  let activeLoad = null;

  const viewer = createMeshViewer($(canvasId), viewerOptions);
  if (viewPreset) viewer.setViewPreset(viewPreset);
  ws.onDestroy(() => viewer.destroy());

  if (viewPresetSelectId && $(viewPresetSelectId)) {
    $(viewPresetSelectId).addEventListener('change', (e) => {
      viewer.setViewPreset(e.target.value);
    });
  }

  const slotMap = new Map(slots.map((s) => [s.role, s]));

  async function loadRole(role, file, signal = null) {
    const slot = slotMap.get(role);
    if (!slot) throw new Error(`Unknown mesh slot: ${role}`);
    const seq = (loadSeqs[role] = (loadSeqs[role] || 0) + 1);
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', onAbort, { once: true });
    activeLoad = controller;
    ws.progress.begin(`Loading ${slot.label || role}…`);
    ws.status(`Loading ${slot.label || role}…`);
    onStateChange?.(states, { loading: true });

    try {
      const loaded = await loadMeshFile(file, { signal: controller.signal, roleLabel: slot.label || role });
      if (seq !== loadSeqs[role]) return null;
      states[role] = loaded;
      ws.setFileInfo(
        slot.infoId,
        slot.dropZoneId,
        `${file.name} (${loaded.mesh.triangleCount.toLocaleString()} tris)`,
      );
      ws.syncCommittedFiles(slot.inputId, [file]);
      ws.clearRun({ resetView: false });
      const msg = await onSlotLoaded?.(role, loaded, states);
      ws.progress.setProgress(0);
      ws.status(msg || `${file.name} loaded`);
      return loaded;
    } catch (err) {
      const prev = states[role];
      ws.syncCommittedFiles(slot.inputId, prev?.file ? [prev.file] : [], { cancelPending: true });
      ws.progress.reset();
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (activeLoad === controller) activeLoad = null;
      ws.progress.stopTimer();
      ws.progress.setCancellable(false);
      onStateChange?.(states, { loading: false });
    }
  }

  for (const slot of slots) {
    ws.bindFileInput(
      slot.inputId,
      (files) => loadRole(slot.role, files[0]),
      {
        dropZone: slot.dropZoneId,
        onDropError: (err) => {
          const isAbort = err?.name === 'AbortError';
          ws.status(isAbort ? 'Loading cancelled' : (err?.message || String(err)), !isAbort);
        },
      },
    );
  }

  ws.onDestroy(() => activeLoad?.abort());

  return {
    viewer,
    states,
    loadRole,
    abortLoad: () => activeLoad?.abort(),
    isLoading: () => Boolean(activeLoad),
    allLoaded: () => slots.every((s) => Boolean(states[s.role])),
    anyLoaded: () => slots.some((s) => Boolean(states[s.role])),
  };
}
