import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './glmsingle.css';
import NiiVueGPU, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';
import { readImageSeries } from '@neurodesk/runtime-support/dcm2niix-client';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  bindFileDrop,
  bindInfoTooltips,
  clearFieldError,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultArchive,
  createResultList,
  createViewerToolbar,
  ProgressManager,
  showFieldError,
} from '@neurodesk/webapp-components/ui';
import { downloadFile, readNiftiHeader } from '@neurodesk/webapp-components/file-io';
import {
  createNiivueAdapter,
  registerAppAutomation,
  registerViewer,
} from '@neurodesk/webapp-components/automation';
import { parseEventsOrDesignText, parseRoiBoldText, resolveParams } from './glmsingle-core.js';
import { percentileSorted } from './gmm.js';
import { mmToNativeVoxel, niftiTrSeconds, sortRunEntries, validateRunPairing } from './pipeline.js';
import { renderDiagnosticsReport } from './charts.js';
import { APP } from './config.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'Single-trial fMRI beta estimation (HRF library, GLMdenoise, FracRidge)',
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
    .concat({ id: 'diagnostics', label: 'Diagnostics', hidden: true, onClick: () => showDiagnostics() }),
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
let activeBold = null; // { mode: 'nifti', files: File[], dims, framesList, tr, rawFiles } | { mode: 'roi', files: File[], texts, labels, nTimesList, rawFiles }
let activeEvents = []; // [{ file: File, text: string }]
let maskFile = null;
let currentOutput = null; // { result, selectedIndex }
let busy = false;
let inputGeneration = 0;
let boldLoadToken = 0;
let eventsLoadToken = 0;
let maskLoadToken = 0;
let previewToken = 0;
let viewerQueue = Promise.resolve();
let activeWorker = null;
let activeController = null;
let jobSeq = 0;
let pendingUndoBatch = null;
let roiAutoDisabledDenoise = false;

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

    if (currentOutput?.result?.mode === 'nifti' && nativeVox) {
      const [nx, ny] = currentOutput.result.dims;
      const flat = nativeVox[0] + nx * (nativeVox[1] + ny * nativeVox[2]);
      if (flat !== currentOutput.selectedIndex) {
        currentOutput.selectedIndex = flat;
        if (activeView === 'diagnostics') refreshDiagnostics();
      }
    }
  });
});

function setViewVisibility(viewId) {
  activeView = viewId;
  const isDiag = viewId === 'diagnostics';
  $('diagnosticsReport').hidden = !isDiag;
  $('gl1').hidden = isDiag;
  toolbar.contrast?.setAvailable?.(!isDiag && activeBold?.mode === 'nifti');
  toolbar.setActive(viewId);
}

function setDiagTabHidden(hidden) {
  const tab = toolbar.viewTabs?.querySelector('[data-view="diagnostics"]');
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

function refreshDiagnostics() {
  if (!currentOutput) return;
  renderDiagnosticsReport($('diagnosticsReport'), currentOutput, {
    onSelectIndex: (idx) => {
      if (!currentOutput) return;
      currentOutput.selectedIndex = idx;
      refreshDiagnostics();
    },
  });
}

function showDiagnostics() {
  if (!currentOutput) return;
  $('emptyState').hidden = true;
  refreshDiagnostics();
  setViewVisibility('diagnostics');
  results.setActive('summary');
}

function clearViewerVolumes() {
  const token = ++previewToken;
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
  const task = viewerQueue
    .catch(() => {})
    .then(async () => {
      await viewerReady;
      if (token !== previewToken) return false;
      setImageViewTabsHidden(false);
      setViewVisibility(activeView === 'diagnostics' ? 'multiplanar' : activeView);
      $('emptyState').hidden = true;
      $('imageLabel').textContent = label || file.name;
      const url = URL.createObjectURL(file);
      try {
        await viewer.loadVolumes([{ url, name: file.name, colormap }]);
        if (token !== previewToken) return false;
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

function moveCrosshairToVoxel(flatIdx) {
  const res = currentOutput?.result;
  if (res?.mode !== 'nifti' || !res.affine) return;
  const [nx, ny] = res.dims;
  const vx = flatIdx % nx;
  const rem = Math.floor(flatIdx / nx);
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
      // Ignore degenerate affine crosshair errors
    }
  }
}

const results = createResultList({
  element: $('resultList'),
  archive: createResultArchive('glmsingle-results.zip', (error) => status(error.message, true)),
  onView: (stage, result) => {
    if (busy) return;
    if (stage === 'summary' || stage === 'xval' || stage === 'roiSummary' || stage === 'betas') {
      showDiagnostics();
      return;
    }
    const cmapMap = {
      r2: 'warm',
      onoffR2: 'warm',
      hrfIndex: 'viridis',
      fracValue: 'plasma',
      noisePool: 'red',
      betasmd: 'cold_hot',
      betasLss: 'cold_hot',
      meanvol: 'gray',
    };
    const cmap = cmapMap[stage] ?? 'gray';
    const expectedGen = inputGeneration;
    void showVolume(result.file, result.description, { colormap: cmap, isStat: stage !== 'meanvol' })
      .then((applied) => {
        if (!applied || expectedGen !== inputGeneration) return;
        results.setActive(stage);
        if (currentOutput?.result?.mode === 'nifti') {
          moveCrosshairToVoxel(currentOutput.selectedIndex >= 0 ? currentOutput.selectedIndex : currentOutput.result.defaultVoxel);
        }
      })
      .catch((error) => status(error.message, true));
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function updateRunEnabled() {
  const ready = Boolean(activeBold && activeEvents.length > 0);
  $('runButton').disabled = busy || !ready;
}

function setBusy(value) {
  busy = value;
  $('imageInput').disabled = value;
  $('eventsInput').disabled = value;
  $('maskInput').disabled = value;
  $('clearMaskButton').disabled = value;
  exampleControl.setDisabled(value);
  for (const btn of $('resultList').querySelectorAll('.nd-view-btn')) btn.disabled = value;
  for (const id of [
    'trInput',
    'stimdurInput',
    'wantLibrary',
    'wantGlmDenoise',
    'wantFracRidge',
    'nPcsInput',
    'pcStopInput',
    'maxPolyDegInput',
    'wantLss',
    'wantPercentBold',
    'wantAutoScale',
  ]) {
    $(id).disabled = value;
  }
  updateRunEnabled();
}

function clearOutputs({ restoreBaseVolume = false } = {}) {
  const hadOutput = Boolean(currentOutput);
  currentOutput = null;
  results.render();
  results.setActive(null);
  $('summary').hidden = true;
  $('summary').textContent = '';
  $('outputSection').open = false;
  $('diagnosticsReport').hidden = true;
  $('diagnosticsReport').replaceChildren();
  setDiagTabHidden(true);
  if (activeView === 'diagnostics') setViewVisibility('multiplanar');
  if (restoreBaseVolume && hadOutput && activeBold?.mode === 'nifti' && activeBold.files[0]) {
    void showVolume(activeBold.files[0], `${activeBold.files[0].name} (4D BOLD, run 1)`, {
      colormap: 'gray',
      isStat: false,
    });
  }
}

function clearEventsUi({ notify = true, cancelPending = false } = {}) {
  activeEvents = [];
  $('eventsInfo').hidden = true;
  $('eventsInfo').textContent = '';
  $('eventsDrop').classList.remove('has-files');
  if (notify) reportInputFiles($('eventsInput'), [], { cancelPending });
  updateRunEnabled();
}

function clearBoldUi({ notify = true, cancelPending = false } = {}) {
  activeBold = null;
  inputGeneration++;
  $('fileInfo').hidden = true;
  $('fileInfo').textContent = '';
  $('dropZone').classList.remove('has-files');
  $('imageLabel').textContent = '';
  $('emptyState').hidden = false;
  $('emptyState').textContent = 'Drop 4D BOLD runs and events.tsv, or choose an example.';
  setImageViewTabsHidden(false);
  void clearViewerVolumes();
  if (notify) reportInputFiles($('imageInput'), [], { cancelPending });
  updateRunEnabled();
}

function clearMaskUi({ notify = true, cancelPending = false } = {}) {
  maskLoadToken++;
  maskFile = null;
  $('maskInfo').hidden = true;
  $('maskInfo').textContent = '';
  $('clearMaskButton').hidden = true;
  $('maskDrop').classList.remove('has-files');
  if (notify) reportInputFiles($('maskInput'), [], { cancelPending });
}

function clearAllInputsUi({ notify = true } = {}) {
  clearOutputs();
  clearBoldUi({ notify });
  clearEventsUi({ notify });
  clearMaskUi({ notify });
}

function syncShellInputsToCommittedState() {
  reportInputFiles($('imageInput'), activeBold ? (activeBold.shellFiles ?? activeBold.files) : []);
  reportInputFiles($('eventsInput'), activeEvents.map((e) => e.file));
  reportInputFiles($('maskInput'), maskFile ? [maskFile] : []);
}

function isNiftiFile(file) {
  return /\.nii(\.gz)?$/i.test(file.name);
}

function isTableFile(file) {
  return /\.(tsv|csv|txt)$/i.test(file.name);
}

function isJsonFile(file) {
  return /\.json$/i.test(file.name);
}

function isEventsFilename(name) {
  return /(?:^|[_\-.])(events?|design)(?:[_\-.]|$)/i.test(name);
}

async function detectTableKind(file) {
  const text = await file.text();
  const clean = text.replace(/^\uFEFF/, '');
  const lines = clean
    .split(/\n/)
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim().length > 0);
  const firstLine = lines[0] || '';
  if (/\bonset\b/i.test(firstLine) || isEventsFilename(file.name)) {
    return { kind: 'events', text };
  }
  // Inspect up to 20 data rows to distinguish binary (0/1) design matrices from continuous ROI BOLD tables
  const sep = firstLine.includes('\t') ? '\t' : firstLine.includes(',') ? ',' : /\s+/;
  const split = (line) =>
    (typeof sep === 'string' ? line.split(sep) : line.trim().split(sep)).map((c) => c.trim());
  const firstCells = split(firstLine);
  const hasHeader = firstCells.some((c) => c === '' || !Number.isFinite(Number(c)));
  const sampleLines = (hasHeader ? lines.slice(1) : lines).slice(0, 20);
  if (sampleLines.length > 0) {
    let sawValue = false;
    let allBinary = true;
    for (const line of sampleLines) {
      for (const cell of split(line)) {
        if (cell === '') {
          allBinary = false;
          break;
        }
        const v = Number(cell);
        if (!Number.isFinite(v) || (v !== 0 && v !== 1)) {
          allBinary = false;
          break;
        }
        sawValue = true;
      }
      if (!allBinary) break;
    }
    if (sawValue && allBinary) {
      return { kind: 'events', text };
    }
  }
  return { kind: 'roi', text };
}

function readRequiredNumber(el, label) {
  const trimmed = el.value.trim();
  if (trimmed === '') {
    const msg = `${label} is required.`;
    showFieldError(el, msg);
    throw new Error(msg);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    const msg = `${label} must be a valid number.`;
    showFieldError(el, msg);
    throw new Error(msg);
  }
  return num;
}

function readUiParams() {
  for (const id of ['trInput', 'stimdurInput', 'nPcsInput', 'pcStopInput', 'maxPolyDegInput']) {
    clearFieldError($(id));
  }
  const tr = readRequiredNumber($('trInput'), 'TR');
  const stimdur = readRequiredNumber($('stimdurInput'), 'Stimulus duration');
  const nPcs = readRequiredNumber($('nPcsInput'), 'Max PCs');
  const pcstop = readRequiredNumber($('pcStopInput'), 'PC stop');
  const polyStr = $('maxPolyDegInput').value.trim();

  const raw = {
    tr,
    stimdur,
    wantlibrary: $('wantLibrary').checked,
    wantglmdenoise: $('wantGlmDenoise').checked,
    wantfracridge: $('wantFracRidge').checked,
    wantlss: $('wantLss').checked,
    wantpercentbold: $('wantPercentBold').checked,
    wantautoscale: $('wantAutoScale').checked,
    n_pcs: nPcs,
    pcstop,
    maxpolydeg: polyStr === '' ? null : polyStr,
  };
  try {
    return resolveParams(raw);
  } catch (error) {
    const msg = error.message;
    if (/pcstop/i.test(msg)) showFieldError($('pcStopInput'), msg);
    else if (/TR/i.test(msg)) showFieldError($('trInput'), msg);
    else if (/Stimulus/i.test(msg)) showFieldError($('stimdurInput'), msg);
    else if (/PCs/i.test(msg)) showFieldError($('nPcsInput'), msg);
    else if (/Polynomial/i.test(msg)) showFieldError($('maxPolyDegInput'), msg);
    throw error;
  }
}

function buildAutomationParams(mode, parameters = {}) {
  const p = parameters || {};
  const out = {
    wantlibrary: p.wantlibrary !== undefined ? Boolean(p.wantlibrary) : true,
    wantglmdenoise: p.wantglmdenoise !== undefined ? Boolean(p.wantglmdenoise) : mode !== 'roi',
    wantfracridge: p.wantfracridge !== undefined ? Boolean(p.wantfracridge) : true,
    wantlss: p.wantlss !== undefined ? Boolean(p.wantlss) : false,
    wantpercentbold: p.wantpercentbold !== undefined ? Boolean(p.wantpercentbold) : true,
    wantautoscale: p.wantautoscale !== undefined ? Boolean(p.wantautoscale) : true,
    n_pcs: p.n_pcs !== undefined ? Number(p.n_pcs) : 10,
    pcstop: p.pcstop !== undefined ? Number(p.pcstop) : 1.05,
    maxpolydeg: p.maxpolydeg !== undefined && p.maxpolydeg !== '' ? p.maxpolydeg : null,
  };
  if (p.tr !== undefined && p.tr !== null && p.tr !== '') {
    out.tr = Number(p.tr);
  }
  if (p.stimdur !== undefined && p.stimdur !== null && p.stimdur !== '') {
    out.stimdur = Number(p.stimdur);
  }
  return out;
}

async function loadEventsFiles(fileList, { silent = false, reportFiles = false } = {}) {
  const token = ++eventsLoadToken;
  const files = sortRunEntries(Array.from(fileList || []).filter((f) => isTableFile(f)));
  if (files.length === 0) throw new Error('Select one or more BIDS events.tsv or design matrix files.');
  const loaded = [];
  const inferredDurs = [];
  const trForParse = Number($('trInput').value) > 0 ? Number($('trInput').value) : 2.0;
  for (const file of files) {
    const text = await file.text();
    if (token !== eventsLoadToken) return false;
    const parsed = parseEventsOrDesignText(text, null, trForParse);
    if (parsed.format === 'events') {
      for (const ev of parsed.events) {
        if (ev.duration !== null && ev.duration > 0) inferredDurs.push(ev.duration);
      }
    }
    loaded.push({ file, text });
  }
  if (token !== eventsLoadToken) return false;
  activeEvents = loaded;
  let missingDurationWarning = '';
  if (inferredDurs.length > 0) {
    inferredDurs.sort((a, b) => a - b);
    const med = percentileSorted(inferredDurs, 50);
    if (Number.isFinite(med) && med > 0) {
      $('stimdurInput').value = String(Number(med.toFixed(6)));
      clearFieldError($('stimdurInput'));
    }
  } else {
    $('stimdurInput').value = '';
    missingDurationWarning = ' No positive event durations found — enter Stimdur (s) before running.';
    log.log('No positive event durations found in loaded events/design; cleared Stimdur so previous values cannot carry over.', 'warn');
  }
  $('eventsInfo').hidden = false;
  $('eventsInfo').textContent =
    loaded.length === 1
      ? `${loaded[0].file.name} (1 run)`
      : `${loaded.length} event/design runs (${loaded.map((e) => e.file.name).join(', ')})`;
  $('eventsDrop').classList.add('has-files');
  clearOutputs({ restoreBaseVolume: true });
  updateRunEnabled();
  if (reportFiles) reportInputFiles($('eventsInput'), loaded.map((e) => e.file));
  if (!silent) status(`Loaded ${loaded.length} event/design file(s).${missingDurationWarning}`);
  return true;
}

async function handleTableSelection(fileList, { silent = false, reportFiles = false } = {}) {
  const files = Array.from(fileList || []).filter(isTableFile);
  if (files.length === 0) return false;
  const eventFiles = [];
  const roiFiles = [];
  for (const file of files) {
    const { kind } = await detectTableKind(file);
    if (kind === 'events') eventFiles.push(file);
    else roiFiles.push(file);
  }
  if (roiFiles.length > 0) {
    const ok = await loadBoldFiles([...roiFiles, ...eventFiles], {
      silent,
      reportFiles: true,
    });
    return ok;
  }
  return loadEventsFiles(eventFiles, { silent, reportFiles });
}

async function loadBoldFiles(
  fileList,
  { silent = false, signal = null, reportFiles = false, explicitEvents = undefined, explicitMask = undefined } = {},
) {
  const token = ++boldLoadToken;
  const hadPriorBold = activeBold !== null;
  const eventsRefAtStart = activeEvents;
  const maskRefAtStart = maskFile;
  const files = Array.from(fileList || []);
  if (files.length === 0) return false;

  const niftiFiles = files.filter(isNiftiFile);
  const tableFiles = files.filter(isTableFile);
  const jsonFiles = files.filter(isJsonFile);
  const otherFiles = files.filter((f) => !isNiftiFile(f) && !isTableFile(f) && !isJsonFile(f));

  // Optional BIDS JSON sidecar TR extraction
  let sidecarTr = null;
  for (const jf of jsonFiles) {
    try {
      const meta = JSON.parse(await jf.text());
      if (token !== boldLoadToken) return false;
      if (Number(meta?.RepetitionTime) > 0) {
        sidecarTr = Number(meta.RepetitionTime);
        break;
      }
    } catch {
      // Ignore malformed JSON sidecar
    }
  }

  // Separate any events.tsv bundled in a multi-file drop from ROI BOLD tables
  const droppedEvents = [];
  const roiTables = [];
  for (const tf of tableFiles) {
    const { kind, text } = await detectTableKind(tf);
    if (token !== boldLoadToken) return false;
    if (kind === 'events') droppedEvents.push({ file: tf, text });
    else roiTables.push({ file: tf, text });
  }

  // Case 1: NIfTI 4D BOLD runs
  if (niftiFiles.length > 0 || otherFiles.length > 0) {
    let boldFiles = sortRunEntries(niftiFiles);
    if (boldFiles.length === 0 && otherFiles.length > 0) {
      status('Converting DICOM series with dcm2niix…');
      const series = await readImageSeries(otherFiles, { signal });
      if (token !== boldLoadToken) return false;
      if (!series?.length) throw new Error('No readable 4D BOLD NIfTI or DICOM series found.');
      boldFiles = sortRunEntries(series.map((s) => s.file));
    }

    const dimsList = [];
    const framesList = [];
    let headerTr = null;
    for (const file of boldFiles) {
      const hdr = await readNiftiHeader(file);
      if (token !== boldLoadToken) return false;
      const nt = hdr.dims[4] || 1;
      if (nt < 10) {
        throw new Error(`${file.name} has only ${nt} volume(s); GLMsingle requires 4D BOLD time-series (>= 10 volumes).`);
      }
      dimsList.push([hdr.dims[1], hdr.dims[2], hdr.dims[3]]);
      framesList.push(nt);
      if (!headerTr) headerTr = niftiTrSeconds(hdr);
    }
    if (token !== boldLoadToken) return false;

    const resolvedTr = sidecarTr ?? headerTr;
    let missingTrWarning = '';
    if (resolvedTr && resolvedTr > 0) {
      $('trInput').value = String(Number(resolvedTr.toFixed(4)));
      clearFieldError($('trInput'));
    } else {
      $('trInput').value = '';
      missingTrWarning = ' TR missing from NIfTI header — enter TR (s) before running.';
      log.log('No valid TR found in NIfTI header or BIDS JSON sidecar; cleared TR field so previous subject TR cannot carry over.', 'warn');
    }

    inputGeneration++;
    activeBold = {
      mode: 'nifti',
      files: boldFiles,
      shellFiles: [...boldFiles, ...jsonFiles],
      dims: dimsList[0],
      framesList,
      tr: resolvedTr ?? null,
      rawFiles: files,
    };

    if (roiAutoDisabledDenoise) {
      $('wantGlmDenoise').checked = true;
      roiAutoDisabledDenoise = false;
    }

    const shapeStr = `${dimsList[0].join('×')} × ${framesList.join('+')} vols`;
    $('fileInfo').hidden = false;
    $('fileInfo').textContent =
      boldFiles.length === 1
        ? `${boldFiles[0].name} (${shapeStr})`
        : `${boldFiles.length} BOLD runs (${shapeStr})`;
    $('dropZone').classList.add('has-files');
    clearOutputs();

    // Always clear stale prior-subject mask and events BEFORE attempting to parse new events/mask,
    // so a malformed new events file can NEVER leave an old subject's events/mask paired with the new BOLD.
    // Compare committed references (not start tokens) so failed in-flight event/mask loads do not preserve old state.
    const eventsCommittedDuringLoad = activeEvents !== eventsRefAtStart;
    const maskCommittedDuringLoad = maskFile !== maskRefAtStart;
    if (explicitMask !== undefined) {
      clearMaskUi({ notify: false });
    } else if (hadPriorBold && !maskCommittedDuringLoad) {
      clearMaskUi({ notify: reportFiles });
    }
    if (explicitEvents !== undefined) {
      clearEventsUi({ notify: false });
    } else if (droppedEvents.length > 0 || (hadPriorBold && !eventsCommittedDuringLoad)) {
      clearEventsUi({ notify: reportFiles });
    }

    if (reportFiles) reportInputFiles($('imageInput'), activeBold.shellFiles);
    await showVolume(boldFiles[0], `${boldFiles[0].name} (4D BOLD, run 1)`, { colormap: 'gray', isStat: false });
    if (token !== boldLoadToken) return false;

    if (explicitEvents !== undefined && explicitEvents.length > 0) {
      await loadEventsFiles(explicitEvents, { silent: true, reportFiles: false });
    } else if (droppedEvents.length > 0) {
      await loadEventsFiles(droppedEvents.map((e) => e.file), { silent: true, reportFiles: true });
    }

    if (explicitMask !== undefined && explicitMask) {
      await loadMaskFile(explicitMask, { silent: true });
    }

    if (token !== boldLoadToken) return false;
    updateRunEnabled();
    if (!silent) {
      const baseMsg =
        activeEvents.length > 0
          ? `Loaded ${boldFiles.length} BOLD run(s) and ${activeEvents.length} event file(s). Ready.`
          : `Loaded ${boldFiles.length} BOLD run(s). Add matching events.tsv to run GLMsingle.`;
      status(`${baseMsg}${missingTrWarning}`);
    }
    return true;
  }

  // Case 2: ROI time-series table(s)
  if (roiTables.length > 0) {
    const sortedRois = sortRunEntries(roiTables.map((r) => r.file));
    const texts = [];
    const nTimesList = [];
    let labels = null;
    let labelSet = null;
    for (const file of sortedRois) {
      const text = await file.text();
      if (token !== boldLoadToken) return false;
      const parsed = parseRoiBoldText(text);
      if (!labels) {
        labels = parsed.labels;
        labelSet = new Set(labels);
      } else {
        if (parsed.nRois !== labels.length) {
          throw new Error(`${file.name} has ${parsed.nRois} ROIs; expected ${labels.length}.`);
        }
        const missing = labels.filter((name) => !parsed.labels.includes(name));
        const extra = parsed.labels.filter((name) => !labelSet.has(name));
        if (missing.length > 0 || extra.length > 0) {
          throw new Error(
            `${file.name} ROI labels do not match ${sortedRois[0].name}` +
              `${missing.length ? ` (missing: ${missing.slice(0, 4).join(', ')})` : ''}` +
              `${extra.length ? ` (unexpected: ${extra.slice(0, 4).join(', ')})` : ''}.`,
          );
        }
      }
      texts.push(text);
      nTimesList.push(parsed.nTimes);
    }
    if (token !== boldLoadToken) return false;

    inputGeneration++;
    activeBold = {
      mode: 'roi',
      files: sortedRois,
      shellFiles: sortedRois,
      texts,
      labels,
      nTimesList,
      rawFiles: files,
    };

    let roiTrWarning = '';
    if (hadPriorBold) {
      $('trInput').value = '';
      roiTrWarning = ' ROI tables do not store TR — enter TR (s) before running.';
      log.log('Switched to ROI table input; cleared TR field so previous subject TR cannot carry over.', 'warn');
    }

    // Disable GLMdenoise by default for small ROI tables so PCs don't wipe out ROI signal
    if ($('wantGlmDenoise').checked && labels.length < 20) {
      $('wantGlmDenoise').checked = false;
      roiAutoDisabledDenoise = true;
      log.log(
        `ROI mode (${labels.length} ROIs): GLMdenoise (Type C) turned off by default for small ROI sets. Re-enable manually if desired.`,
        'info',
      );
    }

    clearMaskUi({ notify: reportFiles });
    await clearViewerVolumes();
    if (token !== boldLoadToken) return false;
    setImageViewTabsHidden(true);
    $('emptyState').hidden = false;
    $('emptyState').textContent = 'ROI time-series loaded. Run GLMsingle to inspect diagnostics.';
    $('fileInfo').hidden = false;
    $('fileInfo').textContent = `${sortedRois.length} ROI run(s) (${labels.length} ROIs × ${nTimesList.join('+')} vols)`;
    $('dropZone').classList.add('has-files');
    clearOutputs();

    const eventsCommittedDuringLoad = activeEvents !== eventsRefAtStart;
    if (explicitEvents !== undefined) {
      clearEventsUi({ notify: false });
    } else if (droppedEvents.length > 0 || (hadPriorBold && !eventsCommittedDuringLoad)) {
      clearEventsUi({ notify: reportFiles });
    }
    if (reportFiles) reportInputFiles($('imageInput'), activeBold.shellFiles);

    if (explicitEvents !== undefined && explicitEvents.length > 0) {
      await loadEventsFiles(explicitEvents, { silent: true, reportFiles: false });
    } else if (droppedEvents.length > 0) {
      await loadEventsFiles(droppedEvents.map((e) => e.file), { silent: true, reportFiles: true });
    }

    if (token !== boldLoadToken) return false;
    updateRunEnabled();
    if (!silent) status(`Loaded ${sortedRois.length} ROI matrix run(s).${roiTrWarning}`);
    return true;
  }

  // Case 3: Only events files dropped on the primary drop area
  if (droppedEvents.length > 0) {
    await loadEventsFiles(droppedEvents.map((e) => e.file), { silent, reportFiles: true });
    return true;
  }

  throw new Error('Unsupported input file type. Drop 4D BOLD NIfTI/DICOM or ROI TSV with events.tsv.');
}

async function loadMaskFile(file, { silent = false } = {}) {
  const token = ++maskLoadToken;
  if (!file) return false;
  const hdr = await readNiftiHeader(file);
  if (token !== maskLoadToken) return false;
  maskFile = file;
  $('maskInfo').hidden = false;
  $('maskInfo').textContent = `${file.name} (${hdr.dims.slice(1, 4).join('×')})`;
  $('clearMaskButton').hidden = false;
  $('maskDrop').classList.add('has-files');
  clearOutputs({ restoreBaseVolume: true });
  if (!silent) status(`Loaded brain mask ${file.name}.`);
  return true;
}

function runWorkerJob(type, payload, signal) {
  return new Promise((resolve, reject) => {
    const id = ++jobSeq;
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    activeWorker = worker;

    const cleanup = () => {
      if (activeWorker === worker) activeWorker = null;
      worker.terminate();
    };

    const onAbort = () => {
      worker.postMessage({ type: 'cancel', id });
      cleanup();
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) {
        cleanup();
        reject(new DOMException('Cancelled', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    worker.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.id !== id) return;
      if (msg.type === 'progress') {
        progress.setProgress(msg.fraction, msg.message);
      } else if (msg.type === 'done') {
        signal?.removeEventListener('abort', onAbort);
        cleanup();
        resolve(msg.result);
      } else if (msg.type === 'cancelled') {
        signal?.removeEventListener('abort', onAbort);
        cleanup();
        reject(new DOMException('Cancelled', 'AbortError'));
      } else if (msg.type === 'error') {
        signal?.removeEventListener('abort', onAbort);
        cleanup();
        reject(new Error(msg.message || 'GLMsingle worker failed.'));
      }
    };
    worker.onerror = (err) => {
      signal?.removeEventListener('abort', onAbort);
      cleanup();
      reject(new Error(err?.message || 'GLMsingle worker error.'));
    };

    worker.postMessage({ type, id, payload });
  });
}

function buildResultMap(res) {
  const stem = res.stem;
  const unitLabel = res.diagnostics.wantpercentbold === false ? 'raw signal' : '% BOLD';
  const stageTag =
    res.diagnostics.wantlss && res.finalStage === 'typeb'
      ? `${res.finalStage.toUpperCase()} (LSS)`
      : res.finalStage.toUpperCase();

  if (res.mode === 'nifti') {
    const map = {
      r2: {
        description: `${stageTag} Variance Explained (R² %)`,
        file: new File([res.files.r2], `${stem}_R2.nii`, { type: 'application/octet-stream' }),
      },
      betasmd: {
        description: `${stageTag} Single-Trial Betas (${unitLabel}, ${res.diagnostics.totalTrials} vols)`,
        file: new File([res.files.betasmd], `${stem}_betasmd.nii`, { type: 'application/octet-stream' }),
      },
      hrfIndex: {
        description: 'Optimal HRF Index (1–20)',
        file: new File([res.files.hrfIndex], `${stem}_HRFindex.nii`, { type: 'application/octet-stream' }),
      },
    };
    if (res.files.betasLss) {
      map.betasLss = {
        description: `TYPEB (LSS) Single-Trial Betas (${unitLabel}, ${res.diagnostics.totalTrials} vols)`,
        file: new File([res.files.betasLss], `${stem}_typeB_LSS_betasmd.nii`, { type: 'application/octet-stream' }),
      };
    }
    if (res.files.fracValue) {
      map.fracValue = {
        description: 'Type D Ridge Fraction (FRACvalue)',
        file: new File([res.files.fracValue], `${stem}_FRACvalue.nii`, { type: 'application/octet-stream' }),
      };
    }
    if (res.files.noisePool) {
      map.noisePool = {
        description: 'GLMdenoise Noise Pool Mask',
        file: new File([res.files.noisePool], `${stem}_noisepool.nii`, { type: 'application/octet-stream' }),
      };
    }
    map.onoffR2 = {
      description: 'Type A ON-OFF R² (%)',
      file: new File([res.files.onoffR2], `${stem}_onoffR2.nii`, { type: 'application/octet-stream' }),
    };
    map.meanvol = {
      description: 'Mean BOLD Volume',
      file: new File([res.files.meanvol], `${stem}_meanvol.nii`, { type: 'application/octet-stream' }),
    };
    map.summary = {
      description: 'Stage R² & Reliability Summary (TSV)',
      file: new File([res.tables.summaryTsv], `${stem}_summary.tsv`, { type: 'text/tab-separated-values' }),
    };
    map.xval = {
      description: 'GLMdenoise CV Curve (TSV)',
      file: new File([res.tables.xvalTsv], `${stem}_xval_diagnostics.tsv`, { type: 'text/tab-separated-values' }),
      viewable: false,
    };
    map.designInfo = {
      description: 'Design & Provenance (JSON)',
      file: new File([res.tables.designInfoJson], `${stem}_design_info.json`, { type: 'application/json' }),
      viewable: false,
    };
    return map;
  }

  const roiMap = {
    betas: {
      description: `${stageTag} Single-Trial ROI Betas (${unitLabel}, TSV)`,
      file: new File([res.tables.betasTsv], `${stem}_betas_single_trial.tsv`, { type: 'text/tab-separated-values' }),
      handoffFile: new File([res.tables.betasRawTsv], `${stem}_betas_single_trial.tsv`, { type: 'text/tab-separated-values' }),
    },
  };
  if (res.tables.betasLssTsv) {
    roiMap.betasLss = {
      description: `TYPEB (LSS) Single-Trial ROI Betas (${unitLabel}, TSV)`,
      file: new File([res.tables.betasLssTsv], `${stem}_typeB_LSS_betas.tsv`, { type: 'text/tab-separated-values' }),
      handoffFile: new File([res.tables.betasLssRawTsv], `${stem}_typeB_LSS_betas.tsv`, { type: 'text/tab-separated-values' }),
    };
  }
  roiMap.roiSummary = {
    description: 'Per-ROI R², HRF & FRAC Summary (TSV)',
    file: new File([res.tables.roiSummaryTsv], `${stem}_roi_summary.tsv`, { type: 'text/tab-separated-values' }),
    handoffFile: new File([res.tables.roiSummaryRawTsv], `${stem}_roi_summary.tsv`, { type: 'text/tab-separated-values' }),
  };
  roiMap.summary = {
    description: 'Type A–D Stage Summary (TSV)',
    file: new File([res.tables.summaryTsv], `${stem}_summary.tsv`, { type: 'text/tab-separated-values' }),
  };
  roiMap.designInfo = {
    description: 'Design & Provenance (JSON)',
    file: new File([res.tables.designInfoJson], `${stem}_design_info.json`, { type: 'application/json' }),
    viewable: false,
  };
  return roiMap;
}

async function runEstimation({ automationParams = null, inputOverride = null, signal: externalSignal = null } = {}) {
  const bold = inputOverride?.bold ?? activeBold;
  const events = inputOverride?.events ?? activeEvents;
  const mask = inputOverride ? (inputOverride.mask ?? null) : maskFile;

  if (!bold) throw new Error('Load 4D BOLD runs or ROI time-series first.');
  if (!events || events.length === 0) throw new Error('Load matching BIDS events.tsv or design matrix files.');
  validateRunPairing(bold.files, events.map((e) => e.file));

  const params = automationParams !== null ? automationParams : readUiParams();
  const controller = new AbortController();
  activeController = controller;
  const onExtAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExtAbort, { once: true });

  setBusy(true);
  progress.begin('Starting GLMsingle…', { cancellable: true });

  try {
    let result;
    if (bold.mode === 'nifti') {
      const boldRuns = [];
      for (const file of bold.files) {
        boldRuns.push({ name: file.name, buffer: await file.arrayBuffer() });
      }
      const maskBuf = mask ? await mask.arrayBuffer() : null;
      result = await runWorkerJob(
        'run-nifti',
        {
          boldRuns,
          eventTexts: events.map((e) => ({ name: e.file.name, text: e.text })),
          maskBuffer: maskBuf,
          params,
        },
        controller.signal,
      );
    } else {
      result = await runWorkerJob(
        'run-roi',
        {
          roiRuns: bold.files.map((f, idx) => ({ name: f.name, text: bold.texts[idx] })),
          eventTexts: events.map((e) => ({ name: e.file.name, text: e.text })),
          params,
        },
        controller.signal,
      );
    }

    currentOutput = { result, selectedIndex: result.defaultVoxel };
    const resultMap = buildResultMap(result);
    results.render(resultMap);
    $('outputSection').open = true;
    setDiagTabHidden(false);

    const d = result.diagnostics;
    const finalSummary = result.stageSummary[result.finalStage];
    const summaryLine = `Stage ${result.finalStage.toUpperCase()} · ${d.totalTrials} trials (${d.numRuns} run${d.numRuns > 1 ? 's' : ''}) · PCs: ${d.pcnum} · R² p95: ${Number(finalSummary.r2.p95).toFixed(1)}%`;
    $('summary').hidden = false;
    $('summary').textContent = summaryLine;

    for (const w of d.warnings) log.log(w, 'warn');

    if (result.mode === 'nifti') {
      await showVolume(resultMap.r2.file, resultMap.r2.description, { colormap: 'warm', isStat: true });
      results.setActive('r2');
      moveCrosshairToVoxel(result.defaultVoxel);
    } else {
      showDiagnostics();
    }

    const doneMsg = `GLMsingle (${result.finalStage.toUpperCase()}) complete: ${d.totalTrials} trials, ${d.pcnum} PCs, R² max ${Number(finalSummary.r2.max).toFixed(1)}%.`;
    progress.end(doneMsg);
    status(doneMsg);

    const artifacts = Object.entries(resultMap).map(([role, item]) => ({ role, file: item.file }));
    return {
      result,
      artifacts,
      provenance: {
        appVersion: APP.version,
        finalModel: result.finalStage,
        mode: result.mode,
        masked: Boolean(mask),
        numRuns: d.numRuns,
        totalTrials: d.totalTrials,
        conditions: d.conditions,
        tr: d.tr,
        stimdur: d.stimdur,
        wantlibrary: d.wantlibrary,
        wantglmdenoise: d.wantglmdenoise,
        wantfracridge: d.wantfracridge,
        wantlss: d.wantlss,
        wantpercentbold: d.wantpercentbold,
        wantautoscale: d.wantautoscale,
        n_pcs: d.n_pcs,
        pcstop: d.pcstop,
        fracs: d.fracs,
        pcnum: d.pcnum,
        noisePoolCount: d.noisePoolCount,
        brainR2: d.brainR2,
        stageSummary: result.stageSummary,
        warnings: d.warnings,
      },
    };
  } catch (error) {
    if (error?.name === 'AbortError' || controller.signal.aborted) {
      progress.reset();
      status('Cancelled.');
      throw error;
    }
    const msg = error?.message || String(error);
    progress.reset();
    status(msg, true);
    throw error;
  } finally {
    externalSignal?.removeEventListener('abort', onExtAbort);
    if (activeController === controller) activeController = null;
    setBusy(false);
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

// Coalesce same-turn page-drop (`nd-replace`) and Undo events across #imageInput, #eventsInput, and #maskInput
function scheduleReplaceBatch(isUndo, update) {
  if (!pendingUndoBatch) {
    pendingUndoBatch = {
      isUndo,
      hasImage: false,
      files: [],
      hasEvents: false,
      eventFiles: [],
      hasMask: false,
      mask: null,
    };
    queueMicrotask(async () => {
      const batch = pendingUndoBatch;
      pendingUndoBatch = null;
      if (!batch) return;
      exampleControl.cancel();
      if (batch.isUndo) activeController?.abort();
      try {
        if (batch.hasImage) {
          if (!batch.files || batch.files.length === 0) {
            clearAllInputsUi({ notify: !batch.isUndo });
          } else {
            // For a fresh non-undo drop of BOLD without events/mask:
            // - If replacing a prior subject, clear stale events & mask so subjects never mix.
            // - If no prior BOLD existed yet, keep any events/mask the user loaded first.
            // For Undo, restore explicitly whatever was in the Undo snapshot (or keep existing if untouched).
            const explicitEvents = batch.hasEvents
              ? batch.eventFiles
              : batch.isUndo || activeBold === null
                ? activeEvents.map((e) => e.file)
                : [];
            const explicitMask = batch.hasMask
              ? batch.mask
              : batch.isUndo || activeBold === null
                ? maskFile
                : null;
            await loadBoldFiles(batch.files, {
              silent: false,
              reportFiles: false,
              explicitEvents,
              explicitMask,
            });
          }
        } else {
          if (batch.hasEvents) {
            if (batch.eventFiles.length === 0) {
              clearEventsUi({ notify: false });
              clearOutputs({ restoreBaseVolume: true });
            } else if (batch.isUndo) {
              await loadEventsFiles(batch.eventFiles, { silent: false, reportFiles: false });
            } else {
              await handleTableSelection(batch.eventFiles, { silent: false, reportFiles: false });
            }
          }
          if (batch.hasMask) {
            if (!batch.mask) {
              clearMaskUi({ notify: false });
              clearOutputs({ restoreBaseVolume: true });
            } else {
              await loadMaskFile(batch.mask);
            }
          }
        }
      } catch (error) {
        status(error.message, true);
      } finally {
        syncShellInputsToCommittedState();
      }
    });
  }
  if (isUndo) pendingUndoBatch.isUndo = true;
  update(pendingUndoBatch);
}

// Wire example selector
const exampleControl = createExampleSelector({
  examples,
  scope: $('inputSection'),
  onLoad: async (example, { signal, fetchFiles, assertCurrent }) => {
    status(`Loading ${example.label}…`);
    const fetched = await fetchFiles(example.files, { signal });
    assertCurrent();
    const boldFiles = [];
    const eventFiles = [];
    for (let i = 0; i < example.files.length; i++) {
      if (example.files[i].role === 'events') eventFiles.push(fetched[i]);
      else boldFiles.push(fetched[i]);
    }
    clearMaskUi();
    await loadBoldFiles(boldFiles, { silent: true, signal, explicitEvents: eventFiles, explicitMask: null });
    assertCurrent();
    if (example.automation?.parameters?.tr != null) $('trInput').value = String(example.automation.parameters.tr);
    if (example.automation?.parameters?.stimdur != null) $('stimdurInput').value = String(example.automation.parameters.stimdur);
    syncShellInputsToCommittedState();
    status(`Loaded example: ${example.label}. Click Estimate betas.`);
  },
});
$('exampleControl').append(exampleControl);

// File input wiring & Undo / nd-replace coordination
bindFileDrop($('eventsDrop'), $('eventsInput'));
bindFileDrop($('maskDrop'), $('maskInput'));

$('imageInput').addEventListener('nd-replace', (event) => {
  const isUndo = Boolean(event.detail?.undo);
  if (!isUndo) {
    if (activeEvents.length > 0) {
      reportInputFiles($('eventsInput'), activeEvents.map((e) => e.file), { restoreWithUndo: true });
    }
    if (maskFile) {
      reportInputFiles($('maskInput'), [maskFile], { restoreWithUndo: true });
    }
  }
  $('imageInput').addEventListener(
    'change',
    (changeEvent) => {
      const files = Array.from($('imageInput').files || []);
      changeEvent.stopImmediatePropagation();
      $('imageInput').value = '';
      scheduleReplaceBatch(isUndo, (batch) => {
        batch.hasImage = true;
        batch.files = files;
      });
    },
    { capture: true, once: true },
  );
});

$('eventsInput').addEventListener('nd-replace', (event) => {
  const isUndo = Boolean(event.detail?.undo);
  if (!isUndo) {
    if (activeBold) {
      reportInputFiles($('imageInput'), activeBold.shellFiles ?? activeBold.files, { restoreWithUndo: true });
    }
    if (maskFile) {
      reportInputFiles($('maskInput'), [maskFile], { restoreWithUndo: true });
    }
  }
  $('eventsInput').addEventListener(
    'change',
    (changeEvent) => {
      const files = Array.from($('eventsInput').files || []);
      changeEvent.stopImmediatePropagation();
      $('eventsInput').value = '';
      scheduleReplaceBatch(isUndo, (batch) => {
        batch.hasEvents = true;
        batch.eventFiles = files;
      });
    },
    { capture: true, once: true },
  );
});

$('maskInput').addEventListener('nd-replace', (event) => {
  const isUndo = Boolean(event.detail?.undo);
  $('maskInput').addEventListener(
    'change',
    (changeEvent) => {
      const files = Array.from($('maskInput').files || []);
      changeEvent.stopImmediatePropagation();
      $('maskInput').value = '';
      scheduleReplaceBatch(isUndo, (batch) => {
        batch.hasMask = true;
        batch.mask = files[0] ?? null;
      });
    },
    { capture: true, once: true },
  );
});

$('imageInput').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  if (!files.length) return;
  exampleControl.cancel();
  try {
    await loadBoldFiles(files, { reportFiles: true });
  } catch (error) {
    status(error.message, true);
  }
});

$('eventsInput').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  if (!files.length) return;
  exampleControl.cancel();
  try {
    await handleTableSelection(files, { reportFiles: true });
  } catch (error) {
    status(error.message, true);
  }
});

$('maskInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  exampleControl.cancel();
  try {
    await loadMaskFile(file);
  } catch (error) {
    status(error.message, true);
  }
});

$('clearMaskButton').onclick = () => {
  clearMaskUi({ cancelPending: true });
  clearOutputs({ restoreBaseVolume: true });
  status('Brain mask cleared.');
};

$('runButton').onclick = () => {
  void runEstimation().catch(() => {});
};

$('cancelButton').onclick = () => {
  exampleControl.cancel();
  activeController?.abort();
};

// WebMCP viewer & automation registration
void viewerReady.then(() => {
  registerViewer('image', createNiivueAdapter(viewer));
});

async function runAutomationOp(mode, { inputs, parameters, signal }) {
  const boldFiles = sortRunEntries(mode === 'roi' ? (inputs.timeseries || []) : (inputs.bold || []));
  const eventFiles = sortRunEntries(inputs.events || []);
  const mask = mode === 'nifti' ? (inputs.mask?.[0] ?? null) : null;

  let boldInput;
  if (mode === 'roi') {
    const texts = await Promise.all(boldFiles.map((f) => f.text()));
    const parsed = texts.map((t) => parseRoiBoldText(t));
    boldInput = {
      mode: 'roi',
      files: boldFiles,
      texts,
      labels: parsed[0].labels,
      nTimesList: parsed.map((p) => p.nTimes),
      rawFiles: boldFiles,
    };
  } else {
    boldInput = {
      mode: 'nifti',
      files: boldFiles,
      rawFiles: boldFiles,
    };
  }

  const loadedEvents = [];
  for (const ef of eventFiles) {
    loadedEvents.push({ file: ef, text: await ef.text() });
  }

  const automationParams = buildAutomationParams(mode, parameters);
  const { artifacts, provenance } = await runEstimation({
    automationParams,
    inputOverride: { bold: boldInput, events: loadedEvents, mask },
    signal,
  });
  return { artifacts, provenance };
}

registerAppAutomation({
  app: APP.id,
  operations: {
    'estimate-betas': (ctx) => runAutomationOp('nifti', ctx),
    'estimate-roi': (ctx) => runAutomationOp('roi', ctx),
  },
});

window.addEventListener('pagehide', () => {
  exampleControl.destroy();
  activeController?.abort();
});
