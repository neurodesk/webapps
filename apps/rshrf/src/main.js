import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './rshrf.css';
import NiiVueGPU, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';
import { readImageSeries } from '@neurodesk/runtime-support/dcm2niix-client';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultArchive,
  createResultList,
  createViewerToolbar,
  ProgressManager,
  showFieldError,
  clearFieldError,
} from '@neurodesk/webapp-components/ui';
import { downloadFile, readNiftiHeader } from '@neurodesk/webapp-components/file-io';
import {
  createNiivueAdapter,
  registerAppAutomation,
  registerViewer,
} from '@neurodesk/webapp-components/automation';
import { parseTimeSeriesText, resolveParams } from './rshrf-core.js';
import {
  extractNiftiActiveVoxels,
  mergeChunkResults,
  assembleNiftiOutputs,
  niftiTrSeconds,
  mmToNativeVoxel,
} from './pipeline.js';
import { renderCurvesReport } from './charts.js';
import { APP } from './config.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'Resting-state HRF estimation and blind BOLD deconvolution',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

const viewer = new NiiVueGPU({ isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] });
const layouts = {
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};

const toolbar = createViewerToolbar({
  contrast: viewer,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    ['multiplanar', '3-Plane'],
    ['axial', 'Axial'],
    ['coronal', 'Coronal'],
    ['sagittal', 'Sagittal'],
    ['render', '3D'],
  ]
    .map(([id, label], index) => ({ id, label, active: index === 0, onClick: () => showLayout(id) }))
    .concat({ id: 'curves', label: 'HRF & Curves', hidden: true, onClick: () => showCurves() }),
});
$('viewer').prepend(toolbar);

const log = createConsole({ id: 'technicalLog', resizable: true });
$('viewer').append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog({ id: 'infoDialog' });
$('aboutBtn').onclick = () => info.open(`About ${APP.title}`, $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));

let activeView = 'multiplanar';
let activeInput = null; // { mode: 'nifti', file, dims, frames, tr, rawFiles } | { mode: 'timeseries', file, text, labels, nobs, rawFiles }
let maskFile = null;
let currentOutput = null; // { result, selectedIndex, showMean }
let busy = false;
let maskLoadingCount = 0;
let inputGeneration = 0;
let maskGeneration = 0;
let activeOperationController = null;
let activeOperationPromise = null;
let previewToken = 0;
let viewerQueue = Promise.resolve();
let displayedPreview = null; // { file, label, colormap, isStat } | null
let viewerLocationEpoch = 0;
let lastLocationEpoch = -1;
let pendingUndoBatch = null;
let runJobId = 0;

function status(message, error = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function reportInputFiles(inputEl, files, { cancelPending = false, restoreWithUndo = false } = {}) {
  inputEl.dispatchEvent(
    new CustomEvent('nd-files', {
      bubbles: true,
      detail: {
        files: Array.from(files || []),
        ...(cancelPending ? { cancelPending: true } : {}),
        ...(restoreWithUndo ? { restoreWithUndo: true } : {}),
      },
    }),
  );
}

const viewerReady = viewer.attachTo('gl1').then(() => {
  viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
  viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
  viewer.showRender = SHOW_RENDER.ALWAYS;
  viewer.isLegendVisible = false;
  viewer.createExtensionContext().on('locationChange', ({ detail }) => {
    lastLocationEpoch = viewerLocationEpoch;
    const val = detail.values?.[0]?.value;
    const mm = detail.mm;
    const mmStr = Array.isArray(mm) ? `${mm.map((v) => Math.round(v)).join('×')} mm` : '';
    let nativeVox = null;
    if (currentOutput?.result?.mode === 'nifti' && currentOutput.result.invAffine) {
      nativeVox = mmToNativeVoxel(mm, currentOutput.result.invAffine, currentOutput.result.dims);
    }
    const voxDisplay = nativeVox ?? (Array.isArray(detail.vox) ? detail.vox.map((v) => Math.round(v)) : null);
    const voxStr = voxDisplay ? `(${voxDisplay.join(', ')})` : '';
    $('location').textContent = `${mmStr} ${voxStr} ${val == null ? '' : Number(val).toPrecision(4)}`.trim();

    if (currentOutput?.result?.mode === 'nifti') {
      let nextIdx = -1;
      if (nativeVox) {
        const [nx, ny] = currentOutput.result.dims;
        const flat = nativeVox[0] + nx * (nativeVox[1] + ny * nativeVox[2]);
        nextIdx = currentOutput.result.voxelToActive[flat];
      }
      if (nextIdx !== currentOutput.selectedIndex) {
        currentOutput.selectedIndex = nextIdx;
        if (activeView === 'curves') refreshCurves();
      }
    }
  });
});

function syncSelectedVoxelFromCrosshair() {
  if (currentOutput?.result?.mode !== 'nifti' || !currentOutput.result.invAffine) return;
  const mm = typeof viewer.getCrosshairPos === 'function' ? Array.from(viewer.getCrosshairPos()) : null;
  if (!mm || mm.length < 3 || !mm.every(Number.isFinite)) return;
  const nativeVox = mmToNativeVoxel(mm, currentOutput.result.invAffine, currentOutput.result.dims);
  let nextIdx = -1;
  if (nativeVox) {
    const [nx, ny] = currentOutput.result.dims;
    const flat = nativeVox[0] + nx * (nativeVox[1] + ny * nativeVox[2]);
    nextIdx = currentOutput.result.voxelToActive[flat];
  }
  currentOutput.selectedIndex = nextIdx;
  const mmStr = `${mm.map((v) => Math.round(v)).join('×')} mm`;
  const voxStr = nativeVox ? `(${nativeVox.join(', ')})` : '';
  $('location').textContent = `${mmStr} ${voxStr}`.trim();
  if (activeView === 'curves') refreshCurves();
}

function moveCrosshairToActiveVoxel(activeIdx) {
  if (currentOutput?.result?.mode !== 'nifti' || !currentOutput.result.affine || !currentOutput.result.invAffine) {
    return;
  }
  const res = currentOutput.result;
  if (activeIdx < 0 || activeIdx >= res.nActive) {
    syncSelectedVoxelFromCrosshair();
    return;
  }
  const flat = res.voxelIndices[activeIdx];
  const [nx, ny] = res.dims;
  const vx = flat % nx;
  const rem = Math.floor(flat / nx);
  const vy = rem % ny;
  const vz = Math.floor(rem / ny);
  const A = res.affine;
  const mm = [
    A[0][0] * vx + A[0][1] * vy + A[0][2] * vz + A[0][3],
    A[1][0] * vx + A[1][1] * vy + A[1][2] * vz + A[1][3],
    A[2][0] * vx + A[2][1] * vy + A[2][2] * vz + A[2][3],
  ];
  if (typeof viewer.setCrosshairPos === 'function' && mm.every(Number.isFinite)) {
    try {
      viewer.setCrosshairPos(mm);
      viewer.drawScene?.();
    } catch {
      // Ignore viewer crosshair errors on degenerate/singular headers.
    }
  }
  syncSelectedVoxelFromCrosshair();
}

function setViewVisibility(viewId) {
  activeView = viewId;
  const isCurves = viewId === 'curves';
  $('curvesReport').hidden = !isCurves;
  $('gl1').hidden = isCurves;
  toolbar.contrast?.setAvailable?.(!isCurves && activeInput?.mode === 'nifti');
  toolbar.setActive(viewId);
}

function setCurvesTabHidden(hidden) {
  const tab = toolbar.viewTabs?.querySelector('[data-view="curves"]');
  if (tab) tab.hidden = hidden;
}

function setImageViewTabsHidden(hidden) {
  for (const id of Object.keys(layouts)) {
    const tab = toolbar.viewTabs?.querySelector(`[data-view="${id}"]`);
    if (tab) tab.hidden = hidden;
  }
}

function showLayout(layoutId) {
  if (!layouts[layoutId] && layouts[layoutId] !== 0) return;
  setViewVisibility(layoutId);
  void viewerReady.then(() => {
    viewer.sliceType = layouts[layoutId];
    viewer.drawScene();
  });
}

function refreshCurves() {
  if (!currentOutput) return;
  renderCurvesReport($('curvesReport'), currentOutput, {
    onSelectIndex: (idx, showMean) => {
      if (!currentOutput) return;
      currentOutput.selectedIndex = idx;
      currentOutput.showMean = Boolean(showMean);
      refreshCurves();
    },
  });
}

function showCurves() {
  if (!currentOutput) return;
  $('emptyState').hidden = true;
  refreshCurves();
  setViewVisibility('curves');
  results.setActive(currentOutput.result.mode === 'timeseries' ? 'parameters' : 'summary');
}

function clearViewerVolumes() {
  const token = ++previewToken;
  displayedPreview = null;
  viewerLocationEpoch++;
  lastLocationEpoch = -1;
  $('location').textContent = '';
  const task = viewerQueue
    .catch(() => {})
    .then(async () => {
      await viewerReady;
      if (token !== previewToken) return false;
      await viewer.loadVolumes([]);
      if (token !== previewToken) return false;
      toolbar.contrast?.setAvailable?.(false);
      return true;
    });
  viewerQueue = task.catch(() => {});
  return task;
}

function showVolume(file, label, { colormap = 'gray', isStat = false } = {}) {
  const token = ++previewToken;
  viewerLocationEpoch++;
  lastLocationEpoch = -1;
  const task = viewerQueue
    .catch(() => {})
    .then(async () => {
      await viewerReady;
      if (token !== previewToken) return false;
      setImageViewTabsHidden(false);
      setViewVisibility(activeView === 'curves' ? 'multiplanar' : activeView);
      $('emptyState').hidden = true;
      $('imageLabel').textContent = label || file.name;
      const url = URL.createObjectURL(file);
      try {
        await viewer.loadVolumes([{ url, name: file.name, colormap }]);
        if (token !== previewToken) return false;
        displayedPreview = { file, label: label || file.name, colormap, isStat };
        if (isStat && viewer.volumes[0]) {
          viewer.volumes[0].colorbarVisible = true;
          viewer.updateGLVolume();
        }
        toolbar.contrast?.setAvailable?.(true);
        toolbar.contrast?.sync?.();
        return true;
      } finally {
        URL.revokeObjectURL(url);
      }
    });
  viewerQueue = task.catch(() => {});
  return task;
}

const results = createResultList({
  element: $('resultList'),
  archive: createResultArchive('rshrf-results.zip', (error) => status(error.message, true)),
  onView: (stage, result) => {
    if (busy || activeOperationController || maskLoadingCount > 0) return;
    if (stage === 'curves' || stage === 'summary' || stage === 'parameters') {
      showCurves();
      return;
    }
    const cmap =
      stage === 'height'
        ? 'warm'
        : stage === 't2p'
          ? 'viridis'
          : stage === 'fwhm'
            ? 'plasma'
            : stage === 'eventnumber'
              ? 'inferno'
              : 'gray';
    const expectedGen = inputGeneration;
    const expectedMaskGen = maskGeneration;
    void showVolume(result.file, result.description, { colormap: cmap, isStat: stage !== 'deconv' })
      .then((applied) => {
        if (!applied || expectedGen !== inputGeneration || expectedMaskGen !== maskGeneration) return;
        results.setActive(stage);
        if (currentOutput?.result?.mode === 'nifti') {
          moveCrosshairToActiveVoxel(currentOutput.selectedIndex >= 0 ? currentOutput.selectedIndex : currentOutput.result.defaultActiveIdx);
        }
      })
      .catch((error) => status(error.message, true));
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function setBusy(value) {
  busy = value;
  const locked = value || maskLoadingCount > 0;
  $('imageInput').disabled = locked;
  $('maskInput').disabled = locked;
  $('clearMaskButton').disabled = locked;
  exampleControl.setDisabled(locked);
  for (const btn of $('resultList').querySelectorAll('.nd-view-btn')) {
    btn.disabled = locked;
  }
  for (const id of [
    'trInput',
    'estimation',
    'thr',
    'wienerCheck',
    'minOnsetSearch',
    'maxOnsetSearch',
    'passbandLow',
    'passbandHigh',
    'hrfLen',
    'arLag',
    'microtimeT',
    'basisOrder',
    'tdDd',
    'deconvMode',
  ]) {
    $(id).disabled = value;
  }
  $('runButton').disabled = locked || !activeInput;
}

function clearOutputs({ restoreInputPreview = false } = {}) {
  const hadOutput = Boolean(currentOutput);
  currentOutput = null;
  results.render();
  results.setActive(null);
  $('summary').hidden = true;
  $('summary').textContent = '';
  $('outputSection').open = false;
  $('curvesReport').hidden = true;
  $('curvesReport').replaceChildren();
  setCurvesTabHidden(true);
  if (activeView === 'curves') setViewVisibility('multiplanar');
  if (restoreInputPreview && hadOutput && activeInput?.mode === 'nifti' && activeInput.file) {
    void showVolume(activeInput.file, `${activeInput.file.name} (4D BOLD)`, { colormap: 'gray', isStat: false }).catch(() => {});
  }
}

function clearMaskUi({ notify = true, cancelPending = false, restoreWithUndo = false } = {}) {
  maskFile = null;
  $('maskInfo').hidden = true;
  $('maskInfo').textContent = '';
  $('clearMaskButton').hidden = true;
  $('maskDrop').classList.remove('has-files');
  if (notify) reportInputFiles($('maskInput'), [], { cancelPending, restoreWithUndo });
}

function readUiParams(overrides = {}, nobs = null) {
  const fieldIds = [
    'trInput',
    'thr',
    'minOnsetSearch',
    'maxOnsetSearch',
    'passbandLow',
    'passbandHigh',
    'hrfLen',
    'arLag',
    'microtimeT',
    'basisOrder',
  ];
  for (const id of fieldIds) clearFieldError($(id));

  const raw = {
    TR: Number(overrides.tr ?? $('trInput').value),
    estimation: String(overrides.estimation ?? $('estimation').value),
    thr: Number(overrides.thr ?? $('thr').value),
    minOnsetSearch: Number(overrides.minOnsetSearch ?? $('minOnsetSearch').value),
    maxOnsetSearch: Number(overrides.maxOnsetSearch ?? $('maxOnsetSearch').value),
    passbandLow: Number(overrides.passbandLow ?? $('passbandLow').value),
    passbandHigh: Number(overrides.passbandHigh ?? $('passbandHigh').value),
    len: Number(overrides.len ?? $('hrfLen').value),
    AR_lag: Number(overrides.arLag ?? $('arLag').value),
    T: Number(overrides.microtimeT ?? $('microtimeT').value),
    order: Number(overrides.order ?? $('basisOrder').value),
    TD_DD: Number(overrides.tdDd ?? $('tdDd').value),
    wiener: Boolean(overrides.wiener ?? $('wienerCheck').checked),
    deconvMode: String(overrides.deconvMode ?? $('deconvMode').value),
  };

  try {
    return resolveParams(raw, nobs);
  } catch (error) {
    const msg = error.message;
    if (/TR/i.test(msg)) showFieldError($('trInput'), msg);
    else if (/threshold/i.test(msg)) showFieldError($('thr'), msg);
    else if (/onset/i.test(msg)) showFieldError($('maxOnsetSearch'), msg);
    else if (/passband|Nyquist/i.test(msg)) showFieldError($('passbandHigh'), msg);
    else if (/HRF duration|FIR|kernel|shorter/i.test(msg)) showFieldError($('hrfLen'), msg);
    else if (/AR lag|AR\(|Too few timepoints/i.test(msg)) showFieldError($('arLag'), msg);
    else if (/Microtime/i.test(msg)) showFieldError($('microtimeT'), msg);
    else if (/Basis order/i.test(msg)) showFieldError($('basisOrder'), msg);
    throw error;
  }
}

function isTimeSeriesFile(file) {
  return /\.(tsv|csv|txt)$/i.test(file.name);
}

function isNiftiFile(file) {
  return /\.nii(\.gz)?$/i.test(file.name);
}

function isJsonFile(file) {
  return /\.json$/i.test(file.name);
}

function fileStem(name) {
  return String(name || '')
    .replace(/\.(nii\.gz|nii|json)$/i, '')
    .toLowerCase();
}

async function loadMaskFile(file, { clearExistingOutputs = true, notify = true, expectedGen = null } = {}) {
  if (busy || activeOperationController) {
    throw new Error('Cannot change brain mask while processing is active.');
  }
  const myMaskGen = ++maskGeneration;
  if (!file) {
    clearMaskUi({ notify, cancelPending: clearExistingOutputs });
    if (clearExistingOutputs) clearOutputs({ restoreInputPreview: true });
    return;
  }
  if (!isNiftiFile(file)) {
    throw new Error('Brain mask must be a 3D NIfTI file (.nii or .nii.gz).');
  }
  maskLoadingCount++;
  setBusy(busy);
  try {
    const hdr = await readNiftiHeader(file);
    if (myMaskGen !== maskGeneration || (expectedGen != null && expectedGen !== inputGeneration)) {
      return;
    }
    const mDims = hdr.dims || [];
    if (mDims[0] > 3) {
      for (let d = 4; d <= Math.min(7, mDims[0]); d++) {
        if ((mDims[d] ?? 1) > 1) {
          throw new Error(`Brain mask must be a single 3D volume (found axis ${d} length ${mDims[d]}).`);
        }
      }
    }
    maskFile = file;
    $('maskInfo').hidden = false;
    $('maskInfo').textContent = `${file.name} (${hdr.nx}×${hdr.ny}×${hdr.nz})`;
    $('clearMaskButton').hidden = false;
    $('maskDrop').classList.add('has-files');
    if (notify) reportInputFiles($('maskInput'), [file]);
    if (clearExistingOutputs) clearOutputs({ restoreInputPreview: true });
  } finally {
    maskLoadingCount = Math.max(0, maskLoadingCount - 1);
    setBusy(busy);
  }
}

async function loadInputs(filesPromise, signal, { explicitMask = null, overrideTr = null, reportFiles = true } = {}) {
  if (busy || activeOperationController || maskLoadingCount > 0) {
    throw new Error('An operation is already running. Wait or cancel, then retry.');
  }
  const myGen = ++inputGeneration;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', abort, { once: true });
  activeOperationController = controller;
  setBusy(true);
  progress.begin('Loading input…', { cancellable: true });
  status('Loading input…');

  const prevPreview = displayedPreview;
  const prevUiState = {
    view: activeView,
    imageLabel: $('imageLabel').textContent,
    emptyHidden: $('emptyState').hidden,
    emptyText: $('emptyState').textContent,
    imageTabsHidden: activeInput?.mode === 'timeseries',
    hasOutput: Boolean(currentOutput),
  };
  let replacedPreview = false;

  const loadTask = (async () => {
    try {
    const rawFiles = await filesPromise;
    controller.signal.throwIfAborted();
    if (!rawFiles || rawFiles.length === 0) {
      throw new Error('Choose a 4D BOLD NIfTI/DICOM scan or ROI time-series file.');
    }

    const tsFiles = rawFiles.filter(isTimeSeriesFile);
    const nonTsFiles = rawFiles.filter((f) => !isTimeSeriesFile(f));

    if (tsFiles.length > 0 && nonTsFiles.length === 0) {
      if (tsFiles.length > 1) {
        throw new Error(`Choose one ROI time-series file at a time (received ${tsFiles.length}).`);
      }
      const file = tsFiles[0];
      if (!file.size) throw new Error('The selected time-series file is empty.');
      const text = await file.text();
      controller.signal.throwIfAborted();
      const parsed = parseTimeSeriesText(text);
      if (myGen !== inputGeneration) throw new DOMException('Cancelled', 'AbortError');

      // Clear viewer before committing, so cancellation restores prevPreview without losing prior scan/mask/outputs.
      replacedPreview = true;
      const cleared = await clearViewerVolumes();
      controller.signal.throwIfAborted();
      if (!cleared || myGen !== inputGeneration) throw new DOMException('Cancelled', 'AbortError');

      // Commit atomic ROI input state (no awaits after this point).
      clearOutputs();
      maskGeneration++;
      clearMaskUi({ notify: reportFiles, restoreWithUndo: true });

      const nextTr = Number(overrideTr) > 0 ? Number(overrideTr) : 2;
      $('trInput').value = String(nextTr);
      activeInput = {
        mode: 'timeseries',
        file,
        text,
        labels: parsed.labels,
        nobs: parsed.nobs,
        nCols: parsed.nCols,
        nActive: parsed.activeCols.length,
        rawFiles: [file],
      };
      if (reportFiles) reportInputFiles($('imageInput'), [file]);
      setImageViewTabsHidden(true);
      $('fileInfo').hidden = false;
      $('fileInfo').textContent = `${file.name} · ${parsed.nobs} timepoints × ${parsed.nCols} ROIs`;
      $('dropZone').classList.add('has-files');
      $('emptyState').hidden = false;
      $('emptyState').textContent = `${file.name} ready (${parsed.nobs} × ${parsed.nCols}). Click Estimate HRF to view curves.`;
      $('imageLabel').textContent = file.name;
      $('location').textContent = '';
      progress.reset();
      status(`${file.name} loaded (${parsed.nobs} timepoints × ${parsed.nCols} ROIs)`);
      return { input: activeInput, mask: null };
    }

    if (tsFiles.length > 0 && nonTsFiles.length > 0) {
      throw new Error('Do not mix ROI time-series tables and MRI scan files in one upload.');
    }

    // Validate supplied JSON sidecars up front so malformed JSON is never silently ignored.
    const jsonFiles = nonTsFiles.filter(isJsonFile);
    for (const jf of jsonFiles) {
      const txt = await jf.text();
      controller.signal.throwIfAborted();
      try {
        JSON.parse(txt);
      } catch {
        throw new Error(`Invalid JSON sidecar: ${jf.name}`);
      }
    }

    // Separate an optional bundled mask file if provided by example/drop.
    let bundledMask = explicitMask;
    const scanCandidates = [];
    for (const f of nonTsFiles) {
      if (
        !bundledMask &&
        isNiftiFile(f) &&
        /(?:^|[_-])mask\.nii(\.gz)?$/i.test(f.name) &&
        nonTsFiles.filter(isNiftiFile).length > 1
      ) {
        bundledMask = f;
      } else {
        scanCandidates.push(f);
      }
    }

    const series = await readImageSeries(scanCandidates, {
      signal: controller.signal,
      onLog: (line) => log.log(line, 'info'),
    });
    controller.signal.throwIfAborted();
    if (!series.length) throw new Error('No readable NIfTI or DICOM image found.');

    const inspected = [];
    for (const entry of series) {
      const hdr = await readNiftiHeader(entry.image);
      controller.signal.throwIfAborted();
      inspected.push({ entry, hdr, frames: hdr.dims?.[4] ?? 1 });
    }

    const fourD = inspected.filter((item) => item.frames >= 4);
    if (fourD.length === 0) {
      throw new Error(
        `rsHRF requires a 4D BOLD time-series with at least 4 volumes (found ${inspected.map((i) => `${i.entry.image.name}: ${i.frames}`).join(', ')}).`,
      );
    }
    if (fourD.length > 1) {
      throw new Error(
        `Multiple 4D series selected (${fourD.map((i) => i.entry.image.name).join(', ')}). Choose one 4D BOLD series at a time.`,
      );
    }

    const { entry: chosen, hdr: chosenHdr, frames } = fourD[0];
    // Reject unmatched JSON sidecar when its stem does not match the chosen NIfTI image.
    if (jsonFiles.length > 0 && !chosen.sidecar) {
      const matchingJson =
        jsonFiles.length === 1 && fileStem(jsonFiles[0].name) === fileStem(chosen.image.name)
          ? JSON.parse(await jsonFiles[0].text())
          : null;
      if (matchingJson && typeof matchingJson === 'object' && !Array.isArray(matchingJson) && Number(matchingJson.RepetitionTime) > 0) {
        chosen.sidecar = matchingJson;
      } else {
        throw new Error(`JSON sidecar (${jsonFiles.map((f) => f.name).join(', ')}) does not match ${chosen.image.name}.`);
      }
    }

    // Validate optional mask BEFORE committing any state so cancellation/error leaves prior state intact.
    let validatedMaskHdr = null;
    if (bundledMask) {
      if (!isNiftiFile(bundledMask)) {
        throw new Error('Brain mask must be a 3D NIfTI file (.nii or .nii.gz).');
      }
      validatedMaskHdr = await readNiftiHeader(bundledMask);
      controller.signal.throwIfAborted();
      const mDims = validatedMaskHdr.dims || [];
      if (mDims[0] > 3) {
        for (let d = 4; d <= Math.min(7, mDims[0]); d++) {
          if ((mDims[d] ?? 1) > 1) {
            throw new Error(`Brain mask must be a single 3D volume (found axis ${d} length ${mDims[d]}).`);
          }
        }
      }
    }

    const sidecarTr = Number(chosen.sidecar?.RepetitionTime);
    const headerTr = niftiTrSeconds(chosenHdr);
    const detectedTr =
      Number(overrideTr) > 0
        ? Number(overrideTr)
        : sidecarTr > 0
          ? sidecarTr
          : headerTr > 0
            ? headerTr
            : 2.0;

    // Preview in NiiVue BEFORE finalizing commit; restore prior preview/view if cancelled or superseded.
    replacedPreview = true;
    const previewApplied = await showVolume(chosen.image, `${chosen.image.name} (4D BOLD)`, { colormap: 'gray', isStat: false });
    controller.signal.throwIfAborted();
    if (!previewApplied || myGen !== inputGeneration) throw new DOMException('Cancelled', 'AbortError');

    // Commit atomic (scan, mask) input bundle: explicitly clears any previous mask if bundledMask is null.
    clearOutputs();
    $('trInput').value = String(Number(detectedTr.toFixed(4)));
    activeInput = {
      mode: 'nifti',
      file: chosen.image,
      dims: [chosenHdr.nx, chosenHdr.ny, chosenHdr.nz],
      frames,
      tr: detectedTr,
      rawFiles: scanCandidates,
    };

    if (bundledMask && validatedMaskHdr) {
      maskGeneration++;
      maskFile = bundledMask;
      $('maskInfo').hidden = false;
      $('maskInfo').textContent = `${bundledMask.name} (${validatedMaskHdr.nx}×${validatedMaskHdr.ny}×${validatedMaskHdr.nz})`;
      $('clearMaskButton').hidden = false;
      $('maskDrop').classList.add('has-files');
      if (reportFiles) reportInputFiles($('maskInput'), [bundledMask], { restoreWithUndo: true });
    } else {
      maskGeneration++;
      clearMaskUi({ notify: reportFiles, restoreWithUndo: true });
    }

    if (reportFiles) reportInputFiles($('imageInput'), scanCandidates);
    $('fileInfo').hidden = false;
    $('fileInfo').textContent = `${chosen.image.name} · ${chosenHdr.nx}×${chosenHdr.ny}×${chosenHdr.nz} × ${frames} vols (TR ${detectedTr.toFixed(2)} s)`;
    $('dropZone').classList.add('has-files');
    progress.reset();
    status(`${chosen.image.name} loaded (${frames} volumes, TR ${detectedTr.toFixed(2)} s)`);
    return { input: activeInput, mask: maskFile };
    } catch (error) {
      if (replacedPreview && myGen === inputGeneration) {
        if (prevPreview?.file) {
          await showVolume(prevPreview.file, prevPreview.label, prevPreview).catch(() => {});
        } else {
          await clearViewerVolumes().catch(() => {});
          $('imageLabel').textContent = prevUiState.imageLabel;
          $('emptyState').hidden = prevUiState.emptyHidden;
          $('emptyState').textContent = prevUiState.emptyText;
          setImageViewTabsHidden(prevUiState.imageTabsHidden);
          if (prevUiState.view === 'curves' && prevUiState.hasOutput) {
            showCurves();
          } else {
            setViewVisibility(prevUiState.view);
          }
        }
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      if (activeOperationController === controller) activeOperationController = null;
      setBusy(false);
      progress.stopTimer();
      progress.setCancellable(false);
    }
  })();

  activeOperationPromise = loadTask;
  try {
    return await loadTask;
  } finally {
    if (activeOperationPromise === loadTask) activeOperationPromise = null;
  }
}

function clearAllInputsUi({ notify = true } = {}) {
  inputGeneration++;
  maskGeneration++;
  activeInput = null;
  clearMaskUi({ notify });
  clearOutputs();
  $('fileInfo').hidden = true;
  $('fileInfo').textContent = '';
  $('dropZone').classList.remove('has-files');
  $('runButton').disabled = true;
  $('emptyState').hidden = false;
  $('emptyState').textContent = 'Drop a 4D BOLD scan or ROI time-series, or choose an example.';
  void clearViewerVolumes();
  progress.reset();
  status('Drag and drop files');
}

function importFiles(files, options = {}) {
  exampleControl.cancel();
  return loadInputs(files, null, options).catch((error) => {
    const cancelled = error.name === 'AbortError';
    status(cancelled ? 'Loading cancelled' : error.message, !cancelled);
  });
}

function syncShellInputsToCommittedState() {
  reportInputFiles($('imageInput'), activeInput?.rawFiles || []);
  reportInputFiles($('maskInput'), maskFile ? [maskFile] : []);
}

// Collect same-turn Undo events across #imageInput and #maskInput into one scoped batch,
// wait for any aborted load/estimation to settle, apply scan + mask atomically, and
// resynchronize the shell's remembered files with committed state even on cancel/failure.
function scheduleUndoBatch(update) {
  if (!pendingUndoBatch) {
    pendingUndoBatch = { hasImage: false, files: null, hasMask: false, mask: null };
    queueMicrotask(async () => {
      const batch = pendingUndoBatch;
      pendingUndoBatch = null;
      if (!batch) return;
      activeOperationController?.abort();
      const priorOp = activeOperationPromise;
      if (priorOp) await priorOp.catch(() => {});

      try {
        if (batch.hasImage) {
          if (!batch.files || batch.files.length === 0) {
            clearAllInputsUi({ notify: false });
            return;
          }
          await importFiles(Promise.resolve(batch.files), {
            explicitMask: batch.hasMask ? batch.mask : null,
            reportFiles: false,
          });
        } else if (batch.hasMask) {
          await loadMaskFile(batch.mask, { clearExistingOutputs: true, notify: false }).catch((error) =>
            status(error.message, true),
          );
        }
      } finally {
        syncShellInputsToCommittedState();
      }
    });
  }
  update(pendingUndoBatch);
}

$('imageInput').addEventListener('change', (event) => {
  const files = Array.from(event.target.files);
  event.target.value = '';
  if (files.length) void importFiles(Promise.resolve(files));
});

// The shell fires nd-replace immediately before change on page drop and Undo.
// Snapshot any separately loaded mask via restoreWithUndo before a new scan clears it.
$('imageInput').addEventListener('nd-replace', (event) => {
  const isUndo = Boolean(event.detail?.undo);
  if (!isUndo && maskFile) {
    reportInputFiles($('maskInput'), [maskFile], { restoreWithUndo: true });
  }
  $('imageInput').addEventListener(
    'change',
    (changeEvent) => {
      const files = Array.from($('imageInput').files);
      if (isUndo) {
        changeEvent.stopImmediatePropagation();
        $('imageInput').value = '';
        scheduleUndoBatch((batch) => {
          batch.hasImage = true;
          batch.files = files;
        });
        return;
      }
      if (files.length === 0) {
        clearAllInputsUi({ notify: true });
      }
    },
    { capture: true, once: true },
  );
});

// Capture same-turn Undo mask replay even when #maskInput is disabled by an active run or scan load.
$('maskInput').addEventListener('nd-replace', (event) => {
  const isUndo = Boolean(event.detail?.undo);
  $('maskInput').addEventListener(
    'change',
    (changeEvent) => {
      const files = Array.from($('maskInput').files);
      $('maskInput').value = '';
      if (!isUndo) return;
      changeEvent.stopImmediatePropagation();
      scheduleUndoBatch((batch) => {
        batch.hasMask = true;
        batch.mask = files[0] ?? null;
      });
    },
    { capture: true, once: true },
  );
});

$('maskInput').addEventListener('change', (event) => {
  const files = Array.from(event.target.files);
  event.target.value = '';
  if (files.length) {
    if (busy || maskLoadingCount > 0) {
      status('Cannot change brain mask while processing is active.', true);
      return;
    }
    void loadMaskFile(files[0], { expectedGen: inputGeneration })
      .then(() => {
        if (maskFile) status(`Mask loaded: ${maskFile.name}`);
      })
      .catch((error) => status(error.message, true));
  }
});

$('clearMaskButton').addEventListener('click', () => {
  if (busy || maskLoadingCount > 0) return;
  void loadMaskFile(null, { clearExistingOutputs: true, notify: true });
  status('Brain mask cleared');
});

bindFileDrop($('dropZone'), importFiles);
bindFileDrop($('maskDrop'), (filesPromise) => {
  if (busy || maskLoadingCount > 0) {
    status('Cannot change brain mask while processing is active.', true);
    return;
  }
  void Promise.resolve(filesPromise)
    .then((files) => files[0] && loadMaskFile(files[0], { expectedGen: inputGeneration }))
    .then(() => {
      if (maskFile) status(`Mask loaded: ${maskFile.name}`);
    })
    .catch((error) => status(error.message, true));
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    const maskRoleIdx = (example.files || []).findIndex((f) => f.role === 'mask');
    const explicitMask = maskRoleIdx >= 0 ? files[maskRoleIdx] : null;
    const mainFiles = files.filter((_, i) => i !== maskRoleIdx);
    const overrideTr = example.automation?.parameters?.tr ?? null;
    await loadInputs(Promise.resolve(mainFiles), signal, { explicitMask, overrideTr });
    assertCurrent();
  },
});
$('exampleControl').append(exampleControl);

function runSingleWorkerJob(type, payload, transferables, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Cancelled', 'AbortError'));
      return;
    }
    let worker;
    try {
      worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      reject(err);
      return;
    }
    const id = ++runJobId;
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
    };
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(val);
    };
    const onAbort = () => finish(reject, new DOMException('Cancelled', 'AbortError'));

    worker.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || msg.id !== id || settled) return;
      if (msg.type === 'progress') {
        const pct = Math.round(msg.fraction * 100);
        progress.setProgress(msg.fraction);
        $('statusText').textContent = `Estimating HRF (${msg.done.toLocaleString()} / ${msg.total.toLocaleString()} · ${pct}%)`;
      } else if (msg.type === 'done') {
        finish(resolve, msg.result);
      } else if (msg.type === 'cancelled') {
        finish(reject, new DOMException('Cancelled', 'AbortError'));
      } else if (msg.type === 'error') {
        finish(reject, new Error(msg.message || 'rsHRF processing failed.'));
      }
    });
    worker.addEventListener('error', (err) => {
      finish(reject, new Error(err?.message || 'rsHRF worker failed.'));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      worker.postMessage({ type, id, payload }, transferables);
    } catch (err) {
      finish(reject, err);
    }
  });
}

function runParallelChunks(extracted, signal) {
  const { seriesByVoxel, nobs, nActive, runParams } = extracted;
  const maxWorkers = Math.min(4, Math.max(1, navigator.hardwareConcurrency || 2));
  const nWorkers = nActive >= 2000 ? maxWorkers : 1;
  const chunkSize = Math.ceil(nActive / nWorkers);
  const doneCounts = new Int32Array(nWorkers);
  const workers = [];

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Cancelled', 'AbortError'));
      return;
    }

    let settled = false;
    const chunkResults = new Array(nWorkers);
    let completed = 0;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      for (const w of workers) w.terminate();
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => fail(new DOMException('Cancelled', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      for (let wi = 0; wi < nWorkers; wi++) {
        const start = wi * chunkSize;
        const end = Math.min(nActive, start + chunkSize);
        const count = end - start;
        if (count <= 0) {
          completed++;
          continue;
        }
        const slice = seriesByVoxel.slice(start * nobs, end * nobs);
        const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
        workers.push(worker);
        const id = ++runJobId;

        worker.addEventListener('message', (event) => {
          const msg = event.data;
          if (!msg || msg.id !== id || settled) return;
          if (msg.type === 'progress') {
            doneCounts[wi] = msg.done;
            let totalDone = 0;
            for (let k = 0; k < nWorkers; k++) totalDone += doneCounts[k];
            const frac = totalDone / nActive;
            progress.setProgress(frac);
            $('statusText').textContent = `Estimating HRF (${totalDone.toLocaleString()} / ${nActive.toLocaleString()} · ${Math.round(frac * 100)}%)`;
          } else if (msg.type === 'done') {
            chunkResults[wi] = msg.result;
            doneCounts[wi] = count;
            completed++;
            if (completed === nWorkers) {
              try {
                const merged = mergeChunkResults(chunkResults.filter(Boolean));
                settled = true;
                cleanup();
                resolve(merged);
              } catch (mergeErr) {
                fail(mergeErr);
              }
            }
          } else if (msg.type === 'cancelled') {
            fail(new DOMException('Cancelled', 'AbortError'));
          } else if (msg.type === 'error') {
            fail(new Error(msg.message || 'rsHRF worker failed.'));
          }
        });

        worker.addEventListener('error', (err) => {
          fail(new Error(err?.message || 'rsHRF worker failed.'));
        });

        worker.postMessage(
          {
            type: 'run-chunk',
            id,
            payload: { seriesByVoxel: slice, nobs, nActive: count, params: runParams },
          },
          [slice.buffer],
        );
      }
    } catch (spawnErr) {
      fail(spawnErr);
    }
  });
}

async function runEstimation(paramOverrides = {}, externalSignal = null, explicitRunInputs = null) {
  if (busy || activeOperationController || maskLoadingCount > 0) {
    const err = new Error('Another operation is already running. Wait or cancel, then retry.');
    status(err.message, true);
    throw err;
  }
  // Snapshot immutable run inputs so mask/scan changes or automation cannot contaminate this run.
  const runInput = explicitRunInputs ? explicitRunInputs.input : activeInput;
  const runMask = explicitRunInputs ? explicitRunInputs.mask : maskFile;
  if (!runInput) {
    const err = new Error('Load a 4D BOLD scan or ROI time-series first.');
    status(err.message, true);
    throw err;
  }

  const myGen = inputGeneration;
  const myMaskGen = maskGeneration;
  const nobsHint = runInput.mode === 'nifti' ? runInput.frames : runInput.nobs;
  let params;
  try {
    params = readUiParams(paramOverrides, nobsHint);
  } catch (error) {
    status(error.message, true);
    throw error;
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  externalSignal?.throwIfAborted();
  externalSignal?.addEventListener('abort', abort, { once: true });
  activeOperationController = controller;

  setBusy(true);
  progress.begin('Estimating HRF…', { cancellable: true });
  status(`Running rsHRF (${params.estimation}, TR ${params.TR} s, thr ${params.thr} SD)…`);

  const runTask = (async () => {
    try {
    let result;
    if (runInput.mode === 'nifti') {
      const boldBuf = await runInput.file.arrayBuffer();
      controller.signal.throwIfAborted();
      const maskBuf = runMask ? await runMask.arrayBuffer() : null;
      controller.signal.throwIfAborted();

      const extracted = await extractNiftiActiveVoxels({
        boldBuffer: boldBuf,
        boldName: runInput.file.name,
        maskBuffer: maskBuf,
        params,
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();

      const core = await runParallelChunks(extracted, controller.signal);
      controller.signal.throwIfAborted();
      result = assembleNiftiOutputs(extracted, core);
      if (myGen !== inputGeneration || myMaskGen !== maskGeneration) {
        throw new DOMException('Cancelled', 'AbortError');
      }

      const heightFile = new File([result.files.height.buffer], result.files.height.name, { type: 'application/octet-stream' });
      const t2pFile = new File([result.files.t2p.buffer], result.files.t2p.name, { type: 'application/octet-stream' });
      const fwhmFile = new File([result.files.fwhm.buffer], result.files.fwhm.name, { type: 'application/octet-stream' });
      const eventFile = new File([result.files.eventnumber.buffer], result.files.eventnumber.name, { type: 'application/octet-stream' });
      const deconvFile = new File([result.files.deconv.buffer], result.files.deconv.name, { type: 'application/octet-stream' });
      const summaryFile = new File([result.files.summary.text], result.files.summary.name, { type: 'text/tab-separated-values' });
      const meanHrfFile = new File([result.files.meanHrf.text], result.files.meanHrf.name, { type: 'text/tab-separated-values' });

      currentOutput = {
        result,
        selectedIndex: result.defaultActiveIdx,
        showMean: false,
      };

      results.render({
        height: { description: 'Response height map', file: heightFile },
        t2p: { description: 'Time-to-peak map (s)', file: t2pFile },
        fwhm: { description: 'FWHM map (s)', file: fwhmFile },
        eventnumber: { description: 'Pseudo-event count map', file: eventFile },
        deconv: { description: 'Deconvolved 4D BOLD', file: deconvFile },
        summary: { description: 'HRF summary table', file: summaryFile },
        meanHrf: { description: 'Mean HRF curve', file: meanHrfFile, viewable: false },
      });

      $('summary').hidden = false;
      $('summary').textContent = `${result.nActive.toLocaleString()} active voxels · median T2P ${result.summary.time_to_peak_s.median.toFixed(2)} s · median FWHM ${result.summary.fwhm_s.median.toFixed(2)} s`;
      $('outputSection').open = true;
      setCurvesTabHidden(false);
      await showVolume(t2pFile, 'Time-to-Peak (s)', { colormap: 'viridis', isStat: true });
      moveCrosshairToActiveVoxel(result.defaultActiveIdx);
      results.setActive('t2p');
      progress.end('HRF estimation complete');
      status(`HRF estimated across ${result.nActive.toLocaleString()} voxels (${params.estimation})`);

      return {
        artifacts: [
          { role: 'height', file: heightFile },
          { role: 't2p', file: t2pFile },
          { role: 'fwhm', file: fwhmFile },
          { role: 'eventnumber', file: eventFile },
          { role: 'deconv', file: deconvFile },
          { role: 'summary', file: summaryFile },
          { role: 'meanHrf', file: meanHrfFile },
        ],
        provenance: {
          method: params.estimation,
          tr: params.TR,
          wiener: params.wiener,
          masked: Boolean(runMask),
          activeVoxels: result.nActive,
          summary: result.summary,
        },
      };
    } else {
      result = await runSingleWorkerJob(
        'run-timeseries',
        {
          text: runInput.text,
          fileName: runInput.file.name,
          params,
        },
        [],
        controller.signal,
      );
      controller.signal.throwIfAborted();
      if (myGen !== inputGeneration) throw new DOMException('Cancelled', 'AbortError');

      const paramFile = new File([result.files.parameters.text], result.files.parameters.name, { type: 'text/tab-separated-values' });
      const paramHandoffFile = new File([result.files.parameters.rawText], result.files.parameters.name, { type: 'text/tab-separated-values' });
      const curvesFile = new File([result.files.curves.text], result.files.curves.name, { type: 'text/tab-separated-values' });
      const deconvFile = new File([result.files.deconv.text], result.files.deconv.name, { type: 'text/tab-separated-values' });

      currentOutput = {
        result,
        selectedIndex: 0,
        showMean: false,
      };

      results.render({
        parameters: { description: 'ROI HRF parameters (TSV)', file: paramFile, handoffFile: paramHandoffFile },
        curves: { description: 'Estimated HRF curves (TSV)', file: curvesFile },
        deconv: { description: 'Deconvolved BOLD series (TSV)', file: deconvFile, viewable: false },
      });

      $('summary').hidden = false;
      $('summary').textContent = `${result.nActive}/${result.nCols} active ROIs · median T2P ${result.summary.time_to_peak_s.median.toFixed(2)} s · median FWHM ${result.summary.fwhm_s.median.toFixed(2)} s`;
      $('outputSection').open = true;
      setCurvesTabHidden(false);
      showCurves();
      progress.end('HRF estimation complete');
      status(`HRF estimated for ${result.nActive} ROIs (${params.estimation})`);

      return {
        artifacts: [
          { role: 'parameters', file: paramFile },
          { role: 'curves', file: curvesFile },
          { role: 'deconv', file: deconvFile },
        ],
        provenance: {
          method: params.estimation,
          tr: params.TR,
          wiener: params.wiener,
          activeRois: result.nActive,
          summary: result.summary,
        },
      };
    }
  } catch (error) {
    const cancelled = error.name === 'AbortError';
    progress.reset();
    status(cancelled ? 'HRF estimation cancelled' : error.message, !cancelled);
    throw error;
  } finally {
    externalSignal?.removeEventListener('abort', abort);
    if (activeOperationController === controller) activeOperationController = null;
    setBusy(false);
    progress.stopTimer();
    progress.setCancellable(false);
  }
  })();

  activeOperationPromise = runTask;
  try {
    return await runTask;
  } finally {
    if (activeOperationPromise === runTask) activeOperationPromise = null;
  }
}

$('runButton').addEventListener('click', () => {
  if (!busy && activeInput) {
    void runEstimation().catch(() => {});
  }
});

$('cancelButton').onclick = () => {
  exampleControl.cancel();
  activeOperationController?.abort();
};

registerAppAutomation({
  app: APP.id,
  operations: {
    'estimate-hrf': async ({ inputs, parameters, signal }) => {
      const scanFiles = [...(inputs.bold || []), ...(inputs.sidecar || [])];
      // Explicitly pass only the mask declared by this automation call (null when omitted)
      // so a pre-existing page mask can never contaminate an automated run.
      const explicitMask = inputs.mask?.[0] ?? null;
      const loaded = await loadInputs(Promise.resolve(scanFiles), signal, {
        explicitMask,
        overrideTr: parameters?.tr ?? null,
        reportFiles: false,
      });
      return runEstimation(parameters || {}, signal, loaded);
    },
    'estimate-timeseries': async ({ inputs, parameters, signal }) => {
      const loaded = await loadInputs(Promise.resolve(inputs.timeseries || []), signal, {
        explicitMask: null,
        overrideTr: parameters?.tr ?? null,
        reportFiles: false,
      });
      return runEstimation(parameters || {}, signal, loaded);
    },
  },
});

void viewerReady.then(() => {
  const baseAdapter = createNiivueAdapter(viewer);
  registerViewer('image', {
    ...baseAdapter,
    state: () => {
      const st = baseAdapter.state();
      const hasVolumes = Array.isArray(viewer.volumes) && viewer.volumes.length > 0;
      if (!hasVolumes) return { ...st, position: null, location: null };
      if (lastLocationEpoch !== viewerLocationEpoch) return { ...st, location: null };
      return st;
    },
  });
});

window.addEventListener('pagehide', () => {
  exampleControl.destroy();
  activeOperationController?.abort();
});

export default Object.freeze({ workspace, viewer, toolbar, log, info, results });
