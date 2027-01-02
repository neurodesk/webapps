import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './styles.css';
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
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { readTable, missing } from '@neurodesk/datascience-core/table';
import { evaluateCentileCurveFromState } from './engine/normative.js';
import workerUrl from './worker.js?worker&url';
import { APP } from './config.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

const FCON1000_DEFAULT_IDPS = [
  'lh_MeanThickness_thickness',
  'rh_MeanThickness_thickness',
  'Left-Hippocampus',
  'Right-Hippocampus',
  'TotalGrayVol',
];
const QC_COLUMN_PATTERN = /(?:surfaceholes|avg_en|euler|cnr|snr|qc|framewise|fd_|motion)/i;
const SUBJECT_PAGE_SIZE = 100;

// 1. Mount shared workspace shell
const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'Bayesian normative modelling for neuroimaging',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

// 2. Viewer toolbar (4 views) + collapsed resizable technical console
const toolbar = createViewerToolbar({
  views: [
    { id: 'trajectory', label: 'Centile Trajectory', active: true },
    { id: 'distribution', label: 'Z-Score Distribution' },
    { id: 'metrics', label: 'Feature Metrics' },
    { id: 'subjects', label: 'Subject Z-Scores' },
  ],
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
toolbar.addEventListener('nd-view-change', (event) => {
  state.activeView = event.detail.value;
  renderActiveView();
});
$('viewer').prepend(toolbar);

const log = createConsole({ id: 'technicalLog', resizable: true });
$('viewer').append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$('aboutBtn').onclick = () => info.open(`About ${APP.title}`, $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));

const results = createResultList({
  element: $('resultList'),
  archive: createResultArchive('pcntoolkit-results.zip', (err) => status(err.message, true)),
  onView: (stage) => {
    if (stage === 'metrics') setView('metrics');
    else if (stage === 'zscores') setView('subjects');
    else if (stage === 'centiles') setView('trajectory');
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

const state = {
  trainTable: null,
  testTable: null,
  trainFileName: null,
  testFileName: null,
  activeExampleId: null,
  selectedBatch: new Set(),
  selectedResponses: new Set(),
  activeView: 'trajectory',
  activeIdp: null,
  activeBatchSliceKey: null,
  subjectPage: 0,
  worker: null,
  running: false,
  loading: null,
  curveRequestId: 0,
  runMeta: null,
  runPartial: false,
  runConfig: null,
  idpResults: new Map(),
  skippedIdps: [],
};

function setView(viewId) {
  state.activeView = viewId;
  const tab = toolbar.querySelector(`[data-view="${viewId}"]`);
  if (tab) tab.click();
  else renderActiveView();
}

function status(message, isError = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', isError);
  log.log(message, isError ? 'error' : 'info');
}

function setModelMessage(text, kind = 'info') {
  const el = $('modelMessage');
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'nd-message';
    return;
  }
  el.hidden = false;
  el.textContent = text;
  el.className = `nd-message ${kind}`;
}

function escapeCsvCell(value, protectFormulas = true) {
  let text = value == null ? '' : String(value);
  if (protectFormulas && /^[=+\-@\t\r]/.test(text) && !/^[-+]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function fmtExport(value) {
  if (value == null || !Number.isFinite(value)) return '';
  if (value === 0) return '0';
  return Number(value.toPrecision(10)).toString();
}

function makeCsvFile(filename, headers, rows, protectFormulas = true) {
  const lines = [headers.map((h) => escapeCsvCell(h, protectFormulas)).join(',')];
  for (const row of rows) {
    lines.push(row.map((v) => escapeCsvCell(v, protectFormulas)).join(','));
  }
  return new File([`${lines.join('\n')}\n`], filename, { type: 'text/csv;charset=utf-8' });
}

function prepareTableData(parsed, isFconExample) {
  const nRows = parsed.rows.length;
  const numericCols = {};
  const stringCols = {};
  const colMeta = [];

  for (let c = 0; c < parsed.headers.length; c++) {
    const name = parsed.headers[c];
    const desc = parsed.columns[c];
    const strArr = new Array(nRows);
    let min = Infinity;
    let max = -Infinity;
    let numArr = null;
    if (desc.numeric) {
      numArr = new Float64Array(nRows);
    }
    for (let r = 0; r < nRows; r++) {
      let cell = parsed.rows[r][c] ?? '';
      if (isFconExample && name === 'sex') {
        if (cell === '0' || cell === '0.0') cell = 'F';
        else if (cell === '1' || cell === '1.0') cell = 'M';
      }
      const trimmed = cell.trim();
      strArr[r] = missing(trimmed) ? '' : trimmed;
      if (numArr) {
        const val = missing(trimmed) ? NaN : Number(trimmed);
        numArr[r] = val;
        if (Number.isFinite(val)) {
          if (val < min) min = val;
          if (val > max) max = val;
        }
      }
    }
    const isConstant = Boolean(numArr && (!Number.isFinite(min) || max - min === 0));
    const isQc = QC_COLUMN_PATTERN.test(name);
    const isSex = isFconExample && name === 'sex';
    if (numArr && !isSex) numericCols[name] = numArr;
    stringCols[name] = strArr;
    colMeta.push({
      name,
      numeric: Boolean(desc.numeric && !isSex),
      identifier: Boolean(desc.identifier),
      distinct: desc.distinct,
      missing: desc.missing,
      isConstant,
      isQc,
    });
  }

  return {
    headers: parsed.headers,
    nRows,
    numericCols,
    stringCols,
    colMeta,
  };
}

function populateSelectors() {
  const tbl = state.trainTable;
  if (!tbl) return;

  const covSel = $('covariateSelect');
  const idSel = $('subjectIdSelect');
  covSel.replaceChildren();
  idSel.replaceChildren(new Option('Row index (none)', ''));

  const numericCols = tbl.colMeta.filter((c) => c.numeric && !c.identifier && !c.isConstant);
  for (const c of numericCols) {
    covSel.append(new Option(c.name, c.name));
  }
  for (const c of tbl.colMeta) {
    idSel.append(new Option(c.name, c.name));
  }

  // Auto-select age or first numeric column as covariate
  const defaultCov = numericCols.find((c) => /^age$/i.test(c.name))?.name ?? numericCols[0]?.name ?? '';
  covSel.value = defaultCov;
  covSel.disabled = numericCols.length === 0;

  // Auto-select subject ID
  const defaultId = tbl.colMeta.find((c) => /^(?:sub_id|subject_id|participant_id|id)$/i.test(c.name))?.name
    ?? tbl.colMeta.find((c) => c.identifier)?.name
    ?? '';
  idSel.value = defaultId;
  idSel.disabled = false;

  // Candidate batch columns: non-numeric (non-ID) or low-cardinality categorical (<= 40 distinct)
  const batchCandidates = tbl.colMeta.filter((c) => (
    c.name !== defaultCov
    && c.name !== defaultId
    && !c.identifier
    && ((!c.numeric && c.distinct >= 2 && c.distinct <= 60) || (c.numeric && c.distinct >= 2 && c.distinct <= 12 && /^(?:sex|site|gender|scanner|cohort|batch|group)$/i.test(c.name)))
  ));

  state.selectedBatch.clear();
  for (const c of batchCandidates) {
    if (/^(?:sex|site|scanner|batch)$/i.test(c.name)) {
      state.selectedBatch.add(c.name);
    }
  }
  renderBatchChecklist(batchCandidates);

  // Default response IDPs
  state.selectedResponses.clear();
  const availableResponses = getResponseCandidates();
  const hasFconDefaults = FCON1000_DEFAULT_IDPS.every((name) => availableResponses.some((c) => c.name === name && !c.isConstant));
  if (hasFconDefaults) {
    for (const name of FCON1000_DEFAULT_IDPS) state.selectedResponses.add(name);
  } else {
    const valid = availableResponses.filter((c) => !c.isConstant && !c.isQc);
    for (const c of valid.slice(0, 5)) state.selectedResponses.add(c.name);
  }

  $('responseFilter').disabled = false;
  $('selectDefaultIdpsBtn').disabled = false;
  $('selectAllIdpsBtn').disabled = false;
  $('clearIdpsBtn').disabled = false;
  $('splitMode').disabled = Boolean(state.testTable);
  renderResponseChecklist();
  updateRunButtonState();
}

function getResponseCandidates() {
  if (!state.trainTable) return [];
  const cov = $('covariateSelect').value;
  const sid = $('subjectIdSelect').value;
  return state.trainTable.colMeta.filter((c) => (
    c.numeric
    && !c.identifier
    && c.name !== cov
    && c.name !== sid
    && !state.selectedBatch.has(c.name)
  ));
}

function renderBatchChecklist(candidates) {
  const host = $('batchEffectsList');
  host.replaceChildren();
  if (!candidates.length) {
    const p = document.createElement('p');
    p.className = 'nd-hint';
    p.textContent = 'No categorical batch columns detected.';
    host.append(p);
    return;
  }
  for (const c of candidates) {
    const label = document.createElement('label');
    label.className = 'nd-check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selectedBatch.has(c.name);
    cb.addEventListener('change', () => {
      if (cb.checked) {
        state.selectedBatch.add(c.name);
        state.selectedResponses.delete(c.name);
      } else {
        state.selectedBatch.delete(c.name);
      }
      renderResponseChecklist();
      updateRunButtonState();
    });
    label.append(cb, document.createTextNode(` ${c.name} (${c.distinct})`));
    host.append(label);
  }
}

function renderResponseChecklist() {
  const host = $('responseList');
  host.replaceChildren();
  const filter = $('responseFilter').value.trim().toLowerCase();
  const candidates = getResponseCandidates();

  // Remove any selected response no longer in candidates
  const validNames = new Set(candidates.map((c) => c.name));
  for (const name of [...state.selectedResponses]) {
    if (!validNames.has(name)) state.selectedResponses.delete(name);
  }

  const filtered = (filter
    ? candidates.filter((c) => c.name.toLowerCase().includes(filter))
    : candidates
  ).slice().sort((a, b) => Number(state.selectedResponses.has(b.name)) - Number(state.selectedResponses.has(a.name)));

  if (!filtered.length) {
    const p = document.createElement('p');
    p.className = 'nd-hint';
    p.textContent = 'No matching numeric columns.';
    host.append(p);
  } else {
    for (const c of filtered) {
      const label = document.createElement('label');
      label.className = 'nd-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = state.selectedResponses.has(c.name);
      cb.disabled = c.isConstant;
      cb.addEventListener('change', () => {
        if (cb.checked) state.selectedResponses.add(c.name);
        else state.selectedResponses.delete(c.name);
        updateResponseCount();
        updateRunButtonState();
      });
      const suffix = c.isConstant ? ' [constant]' : c.isQc ? ' [QC]' : '';
      label.append(cb, document.createTextNode(` ${c.name}${suffix}`));
      host.append(label);
    }
  }
  updateResponseCount();
}

function updateResponseCount() {
  $('responseCount').textContent = `${state.selectedResponses.size} selected`;
}

function updateRunButtonState() {
  const ready = Boolean(
    state.trainTable
    && $('covariateSelect').value
    && state.selectedResponses.size > 0
    && !state.running
    && !state.loading,
  );
  $('runButton').disabled = !ready;
}

function setInputControlsDisabled(disabled) {
  $('datasetInput').disabled = disabled;
  $('testDatasetInput').disabled = disabled;
  $('clearTestButton').disabled = disabled;
  exampleControl.setDisabled(disabled);
}

function cancelActiveFit() {
  if (state.worker && state.running) {
    state.worker.terminate();
    state.worker = null;
    state.running = false;
    progress.stopTimer();
    progress.setCancellable(false);
    setInputControlsDisabled(false);
  }
}

function clearResultsPanel() {
  state.runMeta = null;
  state.runPartial = false;
  state.idpResults.clear();
  state.skippedIdps = [];
  state.activeIdp = null;
  results.render();
  $('outputSection').open = false;
  $('report').hidden = true;
  $('trajectoryPanel').replaceChildren();
  $('distributionPanel').replaceChildren();
  $('metricsPanel').replaceChildren();
  $('subjectsPanel').replaceChildren();
}

function resetOutputs() {
  clearResultsPanel();
  $('emptyState').hidden = false;
  $('emptyState').textContent = state.trainTable
    ? 'Cohort loaded. Click Fit normative model to compute centiles and Z-scores.'
    : 'Drop a CSV or TSV cohort table here, or choose an example.';
  $('viewerInfo').textContent = state.trainTable
    ? `${state.trainFileName} · ${state.trainTable.nRows} rows × ${state.trainTable.headers.length} columns`
    : '';
  setModelMessage('');
}

async function loadPrimaryFiles(filesPromise, signal, exampleId = null) {
  if (state.loading) throw new Error('A table is still loading. Wait or cancel, then retry.');
  cancelActiveFit();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', abort, { once: true });
  state.loading = controller;
  setInputControlsDisabled(true);
  updateRunButtonState();
  progress.begin('Loading table…');
  status('Loading table…');

  try {
    const files = await filesPromise;
    controller.signal.throwIfAborted();
    if (!files.length || !files[0].size) throw new Error('Choose a nonempty CSV or TSV file.');
    const file = files[0];
    const parsed = await readTable(file);
    controller.signal.throwIfAborted();

    const isFconExample = exampleId === 'fcon1000-idps';
    state.trainTable = prepareTableData(parsed, isFconExample);
    state.trainFileName = file.name;
    state.activeExampleId = exampleId;

    // Clear any previously loaded separate test table when loading a new primary table / example
    clearTestTable(false);

    $('fileInfo').hidden = false;
    $('fileInfo').textContent = `${file.name} · ${state.trainTable.nRows} rows × ${state.trainTable.headers.length} cols`;
    $('dropZone').classList.add('has-files');
    resetOutputs();
    populateSelectors();

    // If a second file was dropped at the same time, load it as the test table
    if (files.length >= 2 && files[1].size > 0) {
      await loadTestFile(files[1], controller.signal);
    }

    progress.reset();
    status(`${file.name} loaded (${state.trainTable.nRows} rows)`);
  } finally {
    signal?.removeEventListener('abort', abort);
    state.loading = null;
    setInputControlsDisabled(false);
    progress.stopTimer();
    progress.setCancellable(false);
    updateRunButtonState();
  }
}

async function loadTestFile(file, signal) {
  cancelActiveFit();
  const ownController = !state.loading ? new AbortController() : null;
  if (ownController) {
    state.loading = ownController;
    setInputControlsDisabled(true);
    updateRunButtonState();
  }
  try {
    const parsed = await readTable(file);
    signal?.throwIfAborted();
    ownController?.signal.throwIfAborted();
    const mapFconSex = state.activeExampleId === 'fcon1000-idps';
    state.testTable = prepareTableData(parsed, mapFconSex);
    state.testFileName = file.name;
    $('testFileInfo').hidden = false;
    $('testFileInfo').textContent = `${file.name} · ${state.testTable.nRows} rows`;
    $('testDropZone').classList.add('has-files');
    $('clearTestButton').hidden = false;
    $('splitMode').disabled = true;
    status(`Separate test table loaded: ${file.name} (${state.testTable.nRows} rows)`);
  } finally {
    if (ownController) {
      state.loading = null;
      setInputControlsDisabled(false);
      updateRunButtonState();
    }
  }
}

function clearTestTable(announce = true) {
  state.testTable = null;
  state.testFileName = null;
  $('testFileInfo').hidden = true;
  $('testFileInfo').textContent = '';
  $('testDropZone').classList.remove('has-files');
  $('clearTestButton').hidden = true;
  if (state.trainTable) $('splitMode').disabled = false;
  if (announce) status('Separate test table cleared');
}

function importPrimaryFiles(files) {
  exampleControl.cancel();
  return loadPrimaryFiles(files).catch((error) => status(
    error.name === 'AbortError' ? 'Loading cancelled' : error.message,
    error.name !== 'AbortError',
  ));
}

$('datasetInput').addEventListener('change', (event) => {
  const files = Array.from(event.target.files);
  event.target.value = '';
  if (files.length) void importPrimaryFiles(Promise.resolve(files));
});
bindFileDrop($('dropZone'), importPrimaryFiles);

$('testDatasetInput').addEventListener('change', (event) => {
  const files = Array.from(event.target.files);
  event.target.value = '';
  if (files.length) {
    loadTestFile(files[0]).catch((err) => status(err.message, true));
  }
});
bindFileDrop($('testDropZone'), (filesPromise) => {
  filesPromise.then((files) => {
    if (files.length) return loadTestFile(files[0]);
  }).catch((err) => status(err.message, true));
});
$('clearTestButton').addEventListener('click', () => clearTestTable(true));

const exampleControl = createExampleSelector({
  examples,
  scope: $('inputSection'),
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadPrimaryFiles(Promise.resolve(files), signal, example.id);
    assertCurrent();
  },
});
$('exampleControl').append(exampleControl);

// Sidebar selector listeners
$('covariateSelect').addEventListener('change', () => {
  clearFieldError($('covariateSelect'));
  renderResponseChecklist();
  updateRunButtonState();
});
$('subjectIdSelect').addEventListener('change', () => {
  renderResponseChecklist();
  updateRunButtonState();
});
$('responseFilter').addEventListener('input', () => renderResponseChecklist());
$('selectDefaultIdpsBtn').addEventListener('click', () => {
  const candidates = getResponseCandidates();
  state.selectedResponses.clear();
  const hasFcon = FCON1000_DEFAULT_IDPS.every((n) => candidates.some((c) => c.name === n && !c.isConstant));
  if (hasFcon) {
    for (const n of FCON1000_DEFAULT_IDPS) state.selectedResponses.add(n);
  } else {
    for (const c of candidates.filter((x) => !x.isConstant && !x.isQc).slice(0, 5)) {
      state.selectedResponses.add(c.name);
    }
  }
  renderResponseChecklist();
  updateRunButtonState();
});
$('selectAllIdpsBtn').addEventListener('click', () => {
  const candidates = getResponseCandidates().filter((c) => !c.isConstant && !c.isQc);
  state.selectedResponses.clear();
  for (const c of candidates) state.selectedResponses.add(c.name);
  renderResponseChecklist();
  updateRunButtonState();
});
$('clearIdpsBtn').addEventListener('click', () => {
  state.selectedResponses.clear();
  renderResponseChecklist();
  updateRunButtonState();
});

// Fitting workflow
function readFitConfig() {
  const covariate = $('covariateSelect').value;
  const subjectId = $('subjectIdSelect').value || null;
  const batchNames = [...state.selectedBatch];
  const responseNames = [...state.selectedResponses];
  const basisType = $('basisType').value;
  const degree = Math.max(1, Math.min(5, Number($('splineDegree').value) || 3));
  const nknots = Math.max(2, Math.min(15, Number($('splineKnots').value) || 5));
  const knotMethod = $('knotMethod').value;
  const warpVal = $('warpSelect').value;
  const warpName = warpVal === 'none' ? null : warpVal;
  const optimizer = $('optimizerSelect').value;
  const scalerType = $('scalerSelect').value;
  const splitMode = $('splitMode').value;
  const rawSeed = $('splitSeed').value.trim();
  const parsedSeed = rawSeed === '' ? 42 : Number(rawSeed);
  const seed = Number.isFinite(parsedSeed) ? Math.trunc(parsedSeed) : 42;
  const fixedEffect = $('fixedEffectCheck').checked;
  const fixedEffectSlope = $('fixedEffectSlopeCheck').checked;
  const excludeUnseenBatchLevels = $('excludeUnseenCheck').checked;

  return {
    covariateNames: [covariate],
    subjectIdName: subjectId,
    batchNames,
    responseNames,
    splitMode,
    seed,
    excludeUnseenBatchLevels,
    inscalerType: scalerType,
    outscalerType: scalerType,
    blrOptions: {
      basisType,
      basisOptions: basisType === 'bspline'
        ? { basisColumn: 0, degree, nknots, knotMethod, leftExpand: 0.05, rightExpand: 0.05 }
        : basisType === 'polynomial'
          ? { basisColumn: 0, degree }
          : { basisColumn: 0 },
      fixedEffect,
      fixedEffectSlope,
      warpName,
      optimizer,
    },
  };
}

function buildDownloadArtifacts() {
  const meta = state.runMeta;
  const fittedList = [...state.idpResults.values()];
  if (!meta || !fittedList.length) return null;

  const isWarped = Boolean(state.runConfig?.blrOptions?.warpName);

  // 1. Z-scores CSV (one row per evaluated test subject, columns per IDP + split info)
  const zHeaders = [
    'subject_id',
    'split',
    meta.covariateNames[0],
    ...meta.batchNames,
    ...fittedList.map((r) => `${r.responseName}_Z`),
    ...fittedList.map((r) => `${r.responseName}_${isWarped ? 'Yhat_truncated_mean' : 'Yhat'}`),
  ];
  const zRows = [];
  for (let i = 0; i < meta.nTestTotal; i++) {
    const row = [
      meta.testSubjectIds[i],
      meta.splitMode === 'insample' ? 'train' : 'test',
      meta.testPrimaryX[i],
      ...meta.testBatchDisplay[i],
    ];
    for (const r of fittedList) {
      const pos = r.posLookup.get(i);
      row.push(pos != null ? r.z[pos].toFixed(6) : '');
    }
    for (const r of fittedList) {
      const pos = r.posLookup.get(i);
      row.push(pos != null ? fmtExport(r.yhat[pos]) : '');
    }
    zRows.push(row);
  }
  const zFile = makeCsvFile('pcntoolkit-zscores.csv', zHeaders, zRows, true);
  const zHandoff = makeCsvFile('pcntoolkit-zscores.csv', zHeaders, zRows, false);

  // 2. Metrics CSV
  const mHeaders = [
    'response_var', 'n_train', 'n_test', 'EXPV', 'Rho', 'Rho_p', 'R2',
    'RMSE', 'SMSE', 'MSLL', 'MLL', 'MACE', 'MACE_unstratified', 'MAPE',
    'ShapiroW', 'Skewness', 'Kurtosis', 'outlier_196_pct', 'outlier_258_pct',
    'extrapolated_n', 'optimizer', 'opt_status', 'nlZ',
  ];
  const mRows = fittedList.map((r) => {
    const m = r.metrics;
    const o = r.modelSummary.optimizer_info;
    return [
      r.responseName, r.nTrain, r.nTest,
      fmtExport(m.EXPV), fmtExport(m.Rho), fmtExport(m.Rho_p), fmtExport(m.R2),
      fmtExport(m.RMSE), fmtExport(m.SMSE), fmtExport(m.MSLL), fmtExport(m.MLL),
      fmtExport(m.MACE), fmtExport(m.MACE_unstratified), fmtExport(m.MAPE),
      fmtExport(m.ShapiroW), fmtExport(m.Skewness), fmtExport(m.Kurtosis),
      m.outlier196Pct.toFixed(2), m.outlier258Pct.toFixed(2),
      r.extrapolatedCount, o.optimizer, o.status, fmtExport(r.modelSummary.nlZ),
    ];
  });
  const mFile = makeCsvFile('pcntoolkit-metrics.csv', mHeaders, mRows, true);
  const mHandoff = makeCsvFile('pcntoolkit-metrics.csv', mHeaders, mRows, false);

  // 3. Centiles CSV (per test observation for each IDP: 5%, 25%, 50%, 75%, 95%)
  const cHeaders = [
    'subject_id',
    meta.covariateNames[0],
    ...meta.batchNames,
    'response_var',
    'Y_observed',
    'c05', 'c25', 'c50', 'c75', 'c95',
    'Z',
  ];
  const cRows = [];
  for (const r of fittedList) {
    for (let k = 0; k < r.nTest; k++) {
      const origPos = r.testKeepPositions[k];
      cRows.push([
        meta.testSubjectIds[origPos],
        meta.testPrimaryX[origPos],
        ...meta.testBatchDisplay[origPos],
        r.responseName,
        fmtExport(r.y[k]),
        fmtExport(r.centiles[0][k]),
        fmtExport(r.centiles[1][k]),
        fmtExport(r.centiles[2][k]),
        fmtExport(r.centiles[3][k]),
        fmtExport(r.centiles[4][k]),
        r.z[k].toFixed(6),
      ]);
    }
  }
  const cFile = makeCsvFile('pcntoolkit-centiles.csv', cHeaders, cRows, true);

  // 4. Fitted model JSON (explicit webapp schema)
  const modelJson = {
    schema: 'pcntoolkit-webapp-model-v1',
    note: 'Browser-fitted BLR normative model summary (PCNtoolkit v1.4.1 math; not directly loadable by Python NormativeModel.load).',
    app_version: APP.version,
    partial: state.runPartial,
    config: state.runConfig,
    split: {
      mode: meta.splitMode,
      seed: meta.seed,
      n_train: meta.nTrainTotal,
      n_test: meta.nTestTotal,
      excluded_unseen_batch_rows: meta.excludedUnseenCount,
      note: 'In-browser stratified split uses Mulberry32 PRNG (differs from scikit-learn MT19937).',
    },
    batch_effects_maps: meta.beMaps,
    models: Object.fromEntries(fittedList.map((r) => [r.responseName, {
      ...r.modelSummary,
      outscaler: r.outscaler,
      metrics: r.metrics,
    }])),
    skipped: state.skippedIdps,
  };
  const jsonFile = new File(
    [JSON.stringify(modelJson, null, 2)],
    'pcntoolkit-fitted-model.json',
    { type: 'application/json;charset=utf-8' },
  );

  return { zFile, zHandoff, mFile, mHandoff, cFile, jsonFile };
}

function finalizeRun(cancelled = false) {
  state.running = false;
  state.runPartial = cancelled;
  progress.stopTimer();
  progress.setCancellable(false);
  setInputControlsDisabled(false);
  updateRunButtonState();

  const fittedCount = state.idpResults.size;
  if (fittedCount === 0) {
    if (cancelled) status('Fitting cancelled before any IDP completed.');
    else status('No IDPs could be fitted. Check technical log for details.', true);
    return null;
  }

  const artifacts = buildDownloadArtifacts();
  results.render({
    zscores: {
      description: `Normative Z-scores (${fittedCount} IDP${fittedCount === 1 ? '' : 's'})`,
      file: artifacts.zFile,
      handoffFile: results.canOpen('CSV') ? artifacts.zHandoff : null,
    },
    metrics: {
      description: `Evaluation metrics (${fittedCount} IDP${fittedCount === 1 ? '' : 's'})`,
      file: artifacts.mFile,
      handoffFile: results.canOpen('CSV') ? artifacts.mHandoff : null,
    },
    centiles: {
      description: 'Normative centiles (5th–95th)',
      file: artifacts.cFile,
      handoffFile: null,
    },
    model: {
      description: 'Fitted BLR model summary',
      file: artifacts.jsonFile,
      viewable: false,
      handoffFile: null,
    },
  });
  $('outputSection').open = true;

  populateReportControls();
  $('emptyState').hidden = true;
  $('report').hidden = false;
  renderActiveView();

  const label = cancelled
    ? `Partial results: ${fittedCount} IDP(s) fitted before cancellation`
    : `Fitted ${fittedCount} IDP${fittedCount === 1 ? '' : 's'} (train=${state.runMeta.nTrainTotal}, test=${state.runMeta.nTestTotal})`;
  progress.end(label);
  status(label);

  if (state.runConfig?.blrOptions?.warpName && state.runConfig.blrOptions.optimizer === 'l-bfgs-b') {
    setModelMessage(
      'Warped BLR with L-BFGS-B follows single-threaded PCNtoolkit v1.4.1 defaults (epsilon=0.1). Try Nelder-Mead in Advanced settings for lower training nlZ.',
      'info',
    );
  }
  return artifacts;
}

function runFit(customConfig = null, { signal = null } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  if (!state.trainTable) {
    showFieldError($('datasetInput'), 'Load a CSV or TSV cohort table first.');
    return Promise.reject(new Error('No cohort table loaded.'));
  }
  const config = customConfig ?? readFitConfig();
  if (!config.covariateNames[0]) {
    showFieldError($('covariateSelect'), 'Select a numeric primary covariate.');
    return Promise.reject(new Error('No primary covariate selected.'));
  }
  if (!config.responseNames.length) {
    setModelMessage('Select at least one response IDP column.', 'error');
    return Promise.reject(new Error('No response IDP columns selected.'));
  }

  // Clear previous outputs immediately so rejected reruns never leave stale downloads behind (H4)
  clearResultsPanel();
  $('emptyState').hidden = false;
  $('emptyState').textContent = 'Fitting normative model…';

  // Validate separate test table has required columns and numeric types
  if (state.testTable) {
    const missingCols = [
      ...config.covariateNames,
      ...config.batchNames,
      ...config.responseNames,
    ].filter((c) => !state.testTable.headers.includes(c));
    if (missingCols.length) {
      const msg = `Test table is missing required columns: ${missingCols.slice(0, 5).join(', ')}`;
      setModelMessage(msg, 'error');
      status(msg, true);
      return Promise.reject(new Error(msg));
    }
    const nonNumeric = [...config.covariateNames, ...config.responseNames]
      .filter((c) => !state.testTable.numericCols[c]);
    if (nonNumeric.length) {
      const msg = `Test table has non-numeric values in required column(s): ${nonNumeric.slice(0, 5).join(', ')}`;
      setModelMessage(msg, 'error');
      status(msg, true);
      return Promise.reject(new Error(msg));
    }
  }

  setModelMessage('');
  cancelActiveFit();

  state.running = true;
  state.runPartial = false;
  state.runConfig = config;
  setInputControlsDisabled(true);
  updateRunButtonState();

  progress.begin(`Fitting ${config.responseNames.length} IDP(s)…`, { cancellable: true });
  status(`Fitting ${config.responseNames.length} IDP(s) with ${config.blrOptions.basisType} BLR (${config.blrOptions.optimizer})…`);

  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { type: 'module' });
    state.worker = worker;
    let settled = false;

    const detachAbort = () => {
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    };

    const onExternalAbort = () => {
      if (settled) return;
      settled = true;
      detachAbort();
      if (state.worker === worker) {
        worker.terminate();
        state.worker = null;
      }
      state.running = false;
      progress.reset();
      setInputControlsDisabled(false);
      clearResultsPanel();
      $('emptyState').hidden = false;
      $('emptyState').textContent = 'Fitting cancelled.';
      updateRunButtonState();
      status('Fitting cancelled');
      reject(signal?.reason ?? new DOMException('Fitting cancelled', 'AbortError'));
    };

    if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const onUserCancel = () => {
      if (settled) return;
      settled = true;
      detachAbort();
      if (state.worker === worker) {
        worker.terminate();
        state.worker = null;
      }
      if (signal) {
        state.running = false;
        progress.reset();
        setInputControlsDisabled(false);
        clearResultsPanel();
        $('emptyState').hidden = false;
        $('emptyState').textContent = 'Fitting cancelled.';
        updateRunButtonState();
        status('Fitting cancelled');
        reject(new DOMException('Fitting cancelled by user', 'AbortError'));
        return;
      }
      const artifacts = finalizeRun(true);
      resolve(artifacts);
    };
    $('cancelButton').onclick = () => {
      exampleControl.cancel();
      state.loading?.abort();
      onUserCancel();
    };

    worker.onmessage = (event) => {
      if (settled) return;
      const msg = event.data;
      if (msg.type === 'unseen-batch') {
        settled = true;
        detachAbort();
        worker.terminate();
        if (state.worker === worker) state.worker = null;
        state.running = false;
        progress.reset();
        setInputControlsDisabled(false);
        clearResultsPanel();
        $('emptyState').hidden = false;
        $('emptyState').textContent = 'Run blocked: test table contains unseen batch levels.';
        updateRunButtonState();
        const details = msg.unseenSummary
          .slice(0, 4)
          .map((u) => `${u.column}="${u.level}" (${u.count})`)
          .join(', ');
        const text = `Test set has ${msg.unseenCount}/${msg.totalTest} rows with unseen batch levels: ${details}. Enable "Exclude unseen test batch levels" in Advanced settings to skip them.`;
        setModelMessage(text, 'warning');
        status(text, true);
        $('advancedSettings').open = true;
        reject(new Error(text));
        return;
      }

      if (msg.type === 'init') {
        state.runMeta = msg.meta;
        if (msg.meta.excludedUnseenCount > 0) {
          log.log(`Excluded ${msg.meta.excludedUnseenCount} test rows with unseen batch levels.`, 'warn');
        }
        return;
      }

      if (msg.type === 'idp-result') {
        progress.setProgress((msg.index + 1) / msg.total, `Fitted ${msg.index + 1}/${msg.total}: ${msg.responseName}`);
        if (msg.skipped) {
          state.skippedIdps.push({ responseName: msg.responseName, reason: msg.skipReason });
          log.log(`Skipped ${msg.responseName}: ${msg.skipReason}`, 'warn');
        } else {
          const posLookup = new Map();
          msg.testKeepPositions.forEach((origPos, k) => posLookup.set(origPos, k));
          state.idpResults.set(msg.responseName, { ...msg, posLookup });
          const o = msg.modelSummary.optimizer_info;
          if (msg.excludedUnseenForIdp > 0) {
            log.log(`${msg.responseName}: excluded ${msg.excludedUnseenForIdp} test row(s) with batch levels absent from training.`, 'warn');
          }
          log.log(
            `${msg.responseName}: EXPV=${msg.metrics.EXPV.toFixed(3)}, Rho=${msg.metrics.Rho.toFixed(3)}, MSLL=${msg.metrics.MSLL.toFixed(3)}, nlZ=${msg.modelSummary.nlZ.toFixed(2)} [${o.optimizer}:${o.status}, ${msg.elapsedMs.toFixed(0)}ms]`,
          );
        }
        return;
      }

      if (msg.type === 'done') {
        settled = true;
        detachAbort();
        worker.terminate();
        if (state.worker === worker) state.worker = null;
        const artifacts = finalizeRun(false);
        resolve(artifacts);
        return;
      }

      if (msg.type === 'error') {
        settled = true;
        detachAbort();
        worker.terminate();
        if (state.worker === worker) state.worker = null;
        state.running = false;
        progress.reset();
        setInputControlsDisabled(false);
        clearResultsPanel();
        updateRunButtonState();
        setModelMessage(msg.message, 'error');
        status(msg.message, true);
        reject(new Error(msg.message));
      }
    };

    worker.onerror = (err) => {
      if (settled) return;
      settled = true;
      detachAbort();
      worker.terminate();
      if (state.worker === worker) state.worker = null;
      state.running = false;
      progress.reset();
      setInputControlsDisabled(false);
      clearResultsPanel();
      updateRunButtonState();
      const message = err.message || 'Worker execution failed.';
      setModelMessage(message, 'error');
      status(message, true);
      reject(new Error(message));
    };

    worker.postMessage({
      type: 'fit',
      payload: {
        trainTable: state.trainTable,
        testTable: state.testTable,
        ...config,
      },
    });
  });
}

$('runButton').addEventListener('click', () => {
  void runFit().catch(() => {});
});

// Report controls & rendering
function getBatchSlices(activeRes = null) {
  const meta = state.runMeta;
  if (!meta || !meta.batchNames.length) {
    return [{ key: '__all__', label: 'All subjects', codes: [] }];
  }
  const presentSets = activeRes?.presentTrainBatchCodes
    ? activeRes.presentTrainBatchCodes.map((arr) => new Set(arr))
    : null;
  const counts = new Map();
  for (let i = 0; i < meta.nTestTotal; i++) {
    const vals = meta.testBatchDisplay[i];
    const codes = meta.batchNames.map((b, d) => meta.beMaps[b][vals[d]]);
    if (presentSets && codes.some((code, d) => !presentSets[d].has(code))) {
      continue;
    }
    const key = vals.join('\u0000');
    if (!counts.has(key)) {
      const label = meta.batchNames.map((b, d) => `${b}=${vals[d]}`).join(', ');
      counts.set(key, { key, label, codes, count: 0 });
    }
    counts.get(key).count += 1;
  }
  const list = [...counts.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  return list.length ? list : [{ key: '__all__', label: 'No trained batch slice', codes: meta.batchNames.map(() => 0), count: 0 }];
}

function populateSliceSelector() {
  const sliceSel = $('batchSliceSelect');
  sliceSel.replaceChildren();
  const activeRes = state.activeIdp ? state.idpResults.get(state.activeIdp) : null;
  const slices = getBatchSlices(activeRes);
  for (const s of slices) {
    const text = s.count != null ? `${s.label} (n=${s.count})` : s.label;
    sliceSel.append(new Option(text, s.key));
  }
  if (!slices.some((s) => s.key === state.activeBatchSliceKey)) {
    state.activeBatchSliceKey = slices[0]?.key ?? '__all__';
  }
  sliceSel.value = state.activeBatchSliceKey;
  $('sliceField').hidden = !state.runMeta?.batchNames?.length;
  $('showAllSlicesWrap').hidden = !state.runMeta?.batchNames?.length;
}

function populateReportControls() {
  const idpSel = $('activeIdpSelect');
  idpSel.replaceChildren();
  for (const name of state.idpResults.keys()) {
    idpSel.append(new Option(name, name));
  }
  if (!state.activeIdp || !state.idpResults.has(state.activeIdp)) {
    state.activeIdp = state.idpResults.keys().next().value ?? null;
  }
  idpSel.value = state.activeIdp ?? '';
  populateSliceSelector();
}

$('activeIdpSelect').addEventListener('change', () => {
  state.activeIdp = $('activeIdpSelect').value;
  state.subjectPage = 0;
  populateSliceSelector();
  renderActiveView();
});
$('batchSliceSelect').addEventListener('change', () => {
  state.activeBatchSliceKey = $('batchSliceSelect').value;
  renderActiveView();
});
$('showAllSlicesCheck').addEventListener('change', () => renderActiveView());
$('outliersOnlyCheck').addEventListener('change', () => {
  state.subjectPage = 0;
  renderActiveView();
});

function renderActiveView() {
  if (!state.runMeta || !state.activeIdp || !state.idpResults.has(state.activeIdp)) return;
  const res = state.idpResults.get(state.activeIdp);
  const view = state.activeView;

  $('trajectoryPanel').hidden = view !== 'trajectory';
  $('distributionPanel').hidden = view !== 'distribution';
  $('metricsPanel').hidden = view !== 'metrics';
  $('subjectsPanel').hidden = view !== 'subjects';

  $('sliceField').hidden = view !== 'trajectory' || !state.runMeta.batchNames.length;
  $('showAllSlicesWrap').hidden = view !== 'trajectory' || !state.runMeta.batchNames.length;
  $('outliersOnlyWrap').hidden = view !== 'subjects';

  const m = res.metrics;
  const o = res.modelSummary.optimizer_info;
  $('viewerInfo').textContent = `${res.responseName} · EXPV ${m.EXPV.toFixed(3)} · Rho ${m.Rho.toFixed(3)} · MSLL ${m.MSLL.toFixed(3)} · |Z|>1.96: ${m.outlier196Pct.toFixed(1)}%`;

  const partialNote = state.runPartial ? 'Partial run (cancelled early). ' : '';
  const extrapNote = res.extrapolatedCount > 0 ? `${res.extrapolatedCount} extrapolated test subject(s) outside training covariate range. ` : '';
  const exclNote = res.excludedUnseenForIdp > 0 ? `${res.excludedUnseenForIdp} test row(s) excluded (batch level absent in training for this IDP). ` : '';
  $('reportNotes').textContent = `${partialNote}${extrapNote}${exclNote}Under a calibrated model, ~5% of subjects exceed |Z|>1.96 per IDP by chance. Optimizer: ${o.optimizer} (${o.status}, nlZ=${res.modelSummary.nlZ.toFixed(2)}).`;

  if (view === 'trajectory') {
    const slices = getBatchSlices(res);
    const activeSlice = slices.find((s) => s.key === state.activeBatchSliceKey) ?? slices[0];
    const meta = state.runMeta;
    $('trajectoryPanel').replaceChildren();
    const curve = evaluateCentileCurveFromState(
      {
        modelSummary: res.modelSummary,
        L: res.choleskyL,
        batchLevelCounts: meta.batchLevelCounts,
        outscaler: res.outscaler,
        inscalers: meta.inscalers,
        P: meta.P,
        covariateMeans: meta.covariateMeans,
      },
      activeSlice.codes,
      100,
    );
    renderTrajectoryWithCurve({
      responseName: res.responseName,
      x: Array.from(curve.x),
      centileLevels: curve.centileLevels,
      curves: curve.curves.map((c) => Array.from(c)),
    });
  } else if (view === 'distribution') {
    import('./plots.js').then(({ renderZDistributionPlot }) => {
      renderZDistributionPlot($('distributionPanel'), {
        z: res.z,
        responseName: res.responseName,
        metrics: res.metrics,
      });
    });
  } else if (view === 'metrics') {
    renderMetricsTable();
  } else if (view === 'subjects') {
    renderSubjectsTable(res);
  }
}

function renderTrajectoryWithCurve(curveMsg) {
  const res = state.idpResults.get(curveMsg.responseName);
  if (!res || state.activeView !== 'trajectory') return;
  const meta = state.runMeta;
  const slices = getBatchSlices(res);
  const activeSlice = slices.find((s) => s.key === state.activeBatchSliceKey) ?? slices[0];
  const showAll = $('showAllSlicesCheck').checked;

  const subjects = [];
  for (let k = 0; k < res.nTest; k++) {
    const origPos = res.testKeepPositions[k];
    const key = meta.batchNames.length ? meta.testBatchDisplay[origPos].join('\u0000') : '__all__';
    if (!showAll && meta.batchNames.length && key !== activeSlice.key) continue;
    subjects.push({
      id: meta.testSubjectIds[origPos],
      x: meta.testPrimaryX[origPos],
      y: res.y[k],
      yhat: res.yhat[k],
      z: res.z[k],
      extrapolated: res.extrapolated[k] === 1,
    });
  }

  import('./plots.js').then(({ renderCentileTrajectoryPlot }) => {
    renderCentileTrajectoryPlot($('trajectoryPanel'), {
      curve: curveMsg,
      subjects,
      covariateName: meta.covariateNames[0],
      responseName: res.responseName,
      batchLabel: showAll ? `${activeSlice.label} curve · all slices overlaid` : activeSlice.label,
      isWarped: Boolean(state.runConfig?.blrOptions?.warpName),
    });
  });
}

function renderMetricsTable() {
  const host = $('metricsPanel');
  host.replaceChildren();
  const table = document.createElement('table');
  table.className = 'nd-data-table nd-wrap-words';

  const thead = document.createElement('thead');
  const hRow = document.createElement('tr');
  for (const col of ['IDP', 'N (tr/te)', 'EXPV', 'Rho', 'R²', 'SMSE', 'MSLL', 'RMSE', 'MACE', 'Shapiro W', '|Z|>1.96', 'Opt']) {
    const th = document.createElement('th');
    th.textContent = col;
    hRow.append(th);
  }
  thead.append(hRow);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (const r of state.idpResults.values()) {
    const tr = document.createElement('tr');
    if (r.responseName === state.activeIdp) tr.className = 'pcn-row-active';
    tr.addEventListener('click', () => {
      state.activeIdp = r.responseName;
      $('activeIdpSelect').value = r.responseName;
      setView('trajectory');
    });
    const m = r.metrics;
    const cells = [
      r.responseName,
      `${r.nTrain}/${r.nTest}`,
      m.EXPV.toFixed(3),
      m.Rho.toFixed(3),
      m.R2.toFixed(3),
      m.SMSE.toFixed(3),
      m.MSLL.toFixed(3),
      m.RMSE.toPrecision(4),
      `${m.MACE.toFixed(3)} (${m.MACE_unstratified.toFixed(3)})`,
      m.ShapiroW.toFixed(4),
      `${m.outlier196Count} (${m.outlier196Pct.toFixed(1)}%)`,
      r.modelSummary.optimizer_info.status,
    ];
    for (const text of cells) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  host.append(table);
}

function renderSubjectsTable(res) {
  const host = $('subjectsPanel');
  host.replaceChildren();
  const meta = state.runMeta;
  const outliersOnly = $('outliersOnlyCheck').checked;
  const isWarped = Boolean(state.runConfig?.blrOptions?.warpName);

  const rows = [];
  for (let k = 0; k < res.nTest; k++) {
    if (outliersOnly && Math.abs(res.z[k]) <= 1.96) continue;
    const origPos = res.testKeepPositions[k];
    rows.push({
      id: meta.testSubjectIds[origPos],
      x: meta.testPrimaryX[origPos],
      batch: meta.testBatchDisplay[origPos].join(', '),
      y: res.y[k],
      yhat: res.yhat[k],
      z: res.z[k],
      c50: res.centiles[2][k],
      extrap: res.extrapolated[k] === 1,
    });
  }

  const totalPages = Math.max(1, Math.ceil(rows.length / SUBJECT_PAGE_SIZE));
  state.subjectPage = Math.min(state.subjectPage, totalPages - 1);
  const start = state.subjectPage * SUBJECT_PAGE_SIZE;
  const pageRows = rows.slice(start, start + SUBJECT_PAGE_SIZE);

  const table = document.createElement('table');
  table.className = 'nd-data-table nd-wrap-words';
  const thead = document.createElement('thead');
  const hRow = document.createElement('tr');
  const headers = [
    'Subject',
    meta.covariateNames[0],
    ...(meta.batchNames.length ? ['Batch'] : []),
    'Observed Y',
    isWarped ? 'Pred mean (trunc)' : 'Predicted Y',
    'Median (50%)',
    'Z-score',
    'Flag',
  ];
  for (const h of headers) {
    const th = document.createElement('th');
    th.textContent = h;
    hRow.append(th);
  }
  thead.append(hRow);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (const r of pageRows) {
    const tr = document.createElement('tr');
    const absZ = Math.abs(r.z);
    if (absZ > 2.58) tr.dataset.flag = 'error';
    else if (absZ > 1.96) tr.dataset.flag = 'warning';
    const flags = [];
    if (absZ > 2.58) flags.push('|Z|>2.58');
    else if (absZ > 1.96) flags.push('|Z|>1.96');
    if (r.extrap) flags.push('extrapolated');

    const cells = [
      r.id,
      Number(r.x).toFixed(2),
      ...(meta.batchNames.length ? [r.batch] : []),
      r.y.toPrecision(5),
      r.yhat.toPrecision(5),
      r.c50.toPrecision(5),
      r.z.toFixed(3),
      flags.join(', ') || '—',
    ];
    for (const text of cells) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  host.append(table);

  if (totalPages > 1) {
    const pager = document.createElement('div');
    pager.className = 'nd-row';
    const prev = document.createElement('button');
    prev.type = 'button';
    prev.className = 'nd-btn nd-btn-secondary nd-btn-sm';
    prev.textContent = 'Previous';
    prev.disabled = state.subjectPage === 0;
    prev.onclick = () => {
      state.subjectPage -= 1;
      renderSubjectsTable(res);
    };
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'nd-btn nd-btn-secondary nd-btn-sm';
    next.textContent = 'Next';
    next.disabled = state.subjectPage >= totalPages - 1;
    next.onclick = () => {
      state.subjectPage += 1;
      renderSubjectsTable(res);
    };
    const infoSpan = document.createElement('span');
    infoSpan.className = 'nd-hint';
    infoSpan.textContent = `Page ${state.subjectPage + 1} of ${totalPages} (${rows.length} rows)`;
    pager.append(prev, infoSpan, next);
    host.append(pager);
  }
}

// WebMCP automation registration
registerAppAutomation({
  app: APP.id,
  operations: {
    'fit-normative-model': async ({ inputs, parameters = {}, signal }) => {
      await loadPrimaryFiles(Promise.resolve(inputs.dataset), signal);
      if (inputs.testDataset?.length) {
        await loadTestFile(inputs.testDataset[0], signal);
      }
      if (parameters.basisType) $('basisType').value = parameters.basisType;
      if (parameters.warpName) $('warpSelect').value = parameters.warpName;
      if (parameters.optimizer) $('optimizerSelect').value = parameters.optimizer;

      const config = readFitConfig();
      const artifacts = await runFit(config, { signal });
      if (!artifacts) throw new Error('Normative model fitting produced no artifacts.');
      return {
        artifacts: [
          { role: 'zscores', file: artifacts.zFile },
          { role: 'metrics', file: artifacts.mFile },
          { role: 'centiles', file: artifacts.cFile },
          { role: 'model', file: artifacts.jsonFile },
        ],
        provenance: {
          method: config.blrOptions.warpName ? 'warped-blr' : 'blr',
          warpName: config.blrOptions.warpName ?? 'none',
          optimizer: config.blrOptions.optimizer,
          basisType: config.blrOptions.basisType,
          idpsFitted: [...state.idpResults.keys()],
        },
      };
    },
  },
});

window.addEventListener('pagehide', () => {
  exampleControl.destroy();
  state.loading?.abort();
  if (state.worker) {
    state.worker.terminate();
    state.worker = null;
  }
});

export default Object.freeze({ workspace, toolbar, log, info, results });
