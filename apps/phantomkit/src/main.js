import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './styles.css';
import { NiiVue, MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  ProgressManager,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
} from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { createNiivueAdapter, registerAppAutomation, registerViewer } from '@neurodesk/webapp-components/automation';
import { readImageSeries, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import {
  SERIES_ROLES,
  buildQaReportJson,
  buildRelaxometryCsv,
  buildSessionPlan,
  buildTemperatureCsv,
  buildVialLabelColormap,
  buildVialStatsCsv,
  decodeNiftiHeader,
  getCalibrationBundle,
  getPhantomSpec,
  gunzipBytes,
  loadCalibrationReference,
  runJsAnalytics,
  stripNiftiExtension,
} from '@neurodesk/phantomkit';
import { APP } from './config.js';
import { renderPhantomReport } from './report-view.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'MRI and PET phantom QA, relaxometry and calibration',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

const nv = new NiiVue({
  isDragDropEnabled: false,
  backColor: [0, 0, 0, 1],
  show3Dcrosshair: true,
  onLocationChange: (data) => {
    if (!data) return;
    $('location').textContent = data.string || '';
  },
});

let viewerReady = false;
let currentView = 'multiplanar';
let viewerDisplayKind = 'base';
let overlayOpacity = 0.65;
let overlayVisible = true;
let loadedSession = [];
let loadedSourceFiles = [];
let sessionPlan = null;
let currentRun = false;
let activeRunToken = 0;
let lastOutput = null;
let loadingController = null;
let activeImagingWorker = null;
let activePyodideWorker = null;
let activeJobReject = null;
let jobSeq = 0;

function setViewerView(viewId) {
  currentView = viewId;
  const isReport = viewId === 'report';
  $('report').hidden = !isReport;
  $('gl1').hidden = isReport;
  if (isReport) {
    $('emptyState').hidden = true;
  } else {
    $('emptyState').hidden = loadedSession.length > 0;
    if (viewerReady) {
      if (viewId === 'multiplanar') {
        nv.setSliceType(SLICE_TYPE.MULTIPLANAR);
        nv.opts.multiplanarShowRender = SHOW_RENDER.ALWAYS;
        nv.setMultiplanarLayout(MULTIPLANAR_TYPE.GRID);
      } else {
        const map = {
          axial: SLICE_TYPE.AXIAL,
          coronal: SLICE_TYPE.CORONAL,
          sagittal: SLICE_TYPE.SAGITTAL,
          render: SLICE_TYPE.RENDER,
        };
        nv.setSliceType(map[viewId] ?? SLICE_TYPE.MULTIPLANAR);
      }
      nv.drawScene();
    }
  }
  toolbar.setActive(viewId);
}

const toolbar = createViewerToolbar({
  contrast: true,
  overlay: {
    label: 'Vials',
    value: overlayOpacity,
    onChange: (val) => {
      overlayOpacity = val;
      if (viewerReady && nv.volumes.length > 1) {
        nv.setOpacity(1, overlayVisible ? overlayOpacity : 0);
      }
    },
  },
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    ['multiplanar', '3-Plane'],
    ['axial', 'Axial'],
    ['coronal', 'Coronal'],
    ['sagittal', 'Sagittal'],
    ['render', '3D'],
    ['report', 'Report'],
  ].map(([id, label], index) => ({
    id,
    label,
    active: index === 0,
    onClick: () => setViewerView(id),
  })),
});
$('viewer').prepend(toolbar);

const log = createConsole({ id: 'technicalLog', resizable: true });
$('viewer').append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog({ id: 'infoDialog' });
$('aboutBtn').onclick = () => info.open(`About ${APP.title}`, $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));

async function initViewer() {
  try {
    await nv.attachToCanvas($('gl1'));
    viewerReady = true;
    toolbar.contrast?.attach?.(nv);
    registerViewer('main', createNiivueAdapter(nv, { label: 'Phantom image viewer' }));
  } catch (error) {
    viewerReady = false;
    log.log(`WebGL2 viewer unavailable (${error?.message || error}); QA processing and Report view remain available.`, 'warning');
  }
}
const viewerInitPromise = initViewer();

function setStatus(message, isError = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', isError);
  log.log(message, isError ? 'error' : 'info');
}

function updatePhantomControls() {
  const phantomId = $('phantomSelect').value;
  const isPet = phantomId === 'PET';
  $('petThresholdField').hidden = !isPet;
  $('tempField').hidden = isPet;

  const ref = loadCalibrationReference(phantomId, 'T1') || loadCalibrationReference(phantomId, 'ADC');
  if (ref?.temperatures?.length) {
    const prev = $('referenceTemp').value;
    $('referenceTemp').replaceChildren();
    for (const t of ref.temperatures) {
      const opt = document.createElement('option');
      opt.value = String(t);
      opt.textContent = `${t} °C`;
      $('referenceTemp').append(opt);
    }
    $('referenceTemp').value = ref.temperatures.map(String).includes(prev) ? prev : ref.defaultTemp;
  }
}

function renderSeriesEditor() {
  const host = $('seriesList');
  host.replaceChildren();
  if (!sessionPlan || !sessionPlan.items.length) {
    return;
  }
  for (const item of sessionPlan.items) {
    const row = document.createElement('div');
    row.className = 'pk-series-item';

    const label = document.createElement('span');
    label.className = 'nd-hint';
    label.textContent = item.isReference ? `${item.name} (ref)` : item.name;
    label.title = item.relativePath;

    const controls = document.createElement('div');
    controls.className = 'nd-row';

    const roleSel = document.createElement('select');
    roleSel.setAttribute('aria-label', `Role for ${item.name}`);
    for (const role of SERIES_ROLES) {
      const opt = document.createElement('option');
      opt.value = role;
      opt.textContent = role;
      if (item.role === role) opt.selected = true;
      roleSel.append(opt);
    }
    roleSel.addEventListener('change', () => {
      item.role = roleSel.value;
      if (item.role !== 'ir' && item.role !== 'te') {
        item.paramMs = null;
        item.ambiguous = false;
      }
      refreshPlanFromEdits();
    });
    controls.append(roleSel);

    if (item.role === 'ir' || item.role === 'te') {
      const numInput = document.createElement('input');
      numInput.type = 'number';
      numInput.step = 'any';
      numInput.min = '0.1';
      numInput.placeholder = item.role === 'ir' ? 'TI ms' : 'TE ms';
      numInput.setAttribute('aria-label', `${item.role.toUpperCase()} in ms for ${item.name}`);
      if (item.paramMs != null && Number.isFinite(item.paramMs)) {
        numInput.value = String(item.paramMs);
      }
      numInput.addEventListener('change', () => {
        const val = Number(numInput.value);
        item.paramMs = Number.isFinite(val) && val > 0 ? val : null;
        item.ambiguous = false;
        item.paramSource = 'manual';
        refreshPlanFromEdits();
      });
      controls.append(numInput);
    }

    row.append(label, controls);
    host.append(row);
  }
}

function refreshPlanFromEdits({ resetRoles = false } = {}) {
  if (!loadedSession.length) {
    sessionPlan = null;
    $('seriesList').replaceChildren();
    return;
  }
  const overrides = resetRoles ? new Map() : new Map((sessionPlan?.items || []).map((i) => [i.id, i]));
  sessionPlan = buildSessionPlan(
    loadedSession.map((entry) => {
      const prev = overrides.get(entry.id);
      return {
        ...entry,
        role: prev?.role,
        paramMs: prev?.paramMs,
        paramSource: prev?.paramSource,
        ambiguous: prev?.ambiguous,
      };
    }),
    $('phantomSelect').value,
  );
  renderSeriesEditor();
  if (sessionPlan.warnings.length) {
    $('seriesConfigSection').open = true;
  }
}

async function displayVolumesInViewer(baseFile, overlayFile = null, phantomId = null, displayKind = 'base') {
  await viewerInitPromise;
  if (!viewerReady || !baseFile) return;
  const urls = [];
  try {
    const baseUrl = URL.createObjectURL(baseFile);
    urls.push(baseUrl);
    const vols = [{ url: baseUrl, name: baseFile.name }];
    if (overlayFile) {
      const overlayUrl = URL.createObjectURL(overlayFile);
      urls.push(overlayUrl);
      vols.push({ url: overlayUrl, name: overlayFile.name, opacity: overlayVisible ? overlayOpacity : 0 });
    }
    await nv.loadVolumes(vols);
    if (overlayFile && nv.volumes.length > 1 && phantomId) {
      await nv.setColormapLabel(1, buildVialLabelColormap(phantomId));
      nv.setOpacity(1, overlayVisible ? overlayOpacity : 0);
      nv.updateGLVolume();
    }
    viewerDisplayKind = displayKind;
  } catch (error) {
    log.log(`Viewer load failed: ${error?.message || error}`, 'warning');
  } finally {
    for (const u of urls) {
      URL.revokeObjectURL(u);
    }
  }
}

function buildResultMapForOutput(output) {
  const resultMap = {
    vial_overlay: { description: `Vial atlas overlay (${output.phantom})`, file: output.artifacts.vial_overlay },
  };
  if (output.artifacts.warped_reference) {
    resultMap.warped_reference = { description: 'Registered scan (template space)', file: output.artifacts.warped_reference };
  }
  resultMap.vial_stats = { description: 'Per-vial ROI statistics (CSV)', file: output.artifacts.vial_stats };
  if (output.artifacts.t1_fits) {
    resultMap.t1_fits = { description: 'T1 inversion-recovery fits (CSV)', file: output.artifacts.t1_fits };
  }
  if (output.artifacts.t2_fits) {
    resultMap.t2_fits = { description: 'T2 spin-echo fits (CSV)', file: output.artifacts.t2_fits };
  }
  if (output.artifacts.temperature) {
    resultMap.temperature = { description: 'ADC temperature estimates (CSV)', file: output.artifacts.temperature };
  }
  resultMap.qa_report = { description: 'Complete QA report (JSON)', file: output.artifacts.qa_report };
  return resultMap;
}

function refreshTemperatureDependentArtifacts(output) {
  const tempKey = String(output.referenceTemperatureC);
  const t1Ref = loadCalibrationReference(output.phantom, 'T1');
  const t2Ref = loadCalibrationReference(output.phantom, 'T2');
  const stem = output.stem;

  output.artifacts.t1_fits = output.analytics.t1Fits?.length
    ? new File([buildRelaxometryCsv(output.analytics.t1Fits, 'T1', t1Ref?.valuesByTemp?.[tempKey])], `${stem}_${output.phantom}_t1_fits.csv`, { type: 'text/csv' })
    : null;
  output.artifacts.t2_fits = output.analytics.t2Fits?.length
    ? new File([buildRelaxometryCsv(output.analytics.t2Fits, 'T2', t2Ref?.valuesByTemp?.[tempKey])], `${stem}_${output.phantom}_t2_fits.csv`, { type: 'text/csv' })
    : null;
  const reportJson = buildQaReportJson({
    phantom: output.phantom,
    appVersion: APP.version,
    analyticsEngine: output.analytics.engine,
    registrationMode: output.registrationMode,
    registrationPreset: output.registrationPreset,
    petMaskThreshold: output.petMaskThreshold,
    referenceSeries: output.refFile?.name || null,
    referenceTemperatureC: output.referenceTemperatureC,
    seriesPlan: output.planSnapshot,
    seriesStats: output.seriesStats,
    analytics: output.analytics,
    warnings: output.warnings,
  });
  output.artifacts.qa_report = new File([reportJson], `${stem}_${output.phantom}_qa_report.json`, {
    type: 'application/json',
  });
  results.render(buildResultMapForOutput(output));
}

const results = createResultList({
  element: $('resultList'),
  onView: async (stage, result) => {
    if (stage === 'vial_overlay' && lastOutput) {
      const needsReload = viewerDisplayKind !== 'overlay' || !viewerReady || nv.volumes.length < 2;
      if (currentView === 'report') setViewerView('multiplanar');
      if (needsReload) {
        overlayVisible = true;
        await displayVolumesInViewer(lastOutput.refFile, lastOutput.artifacts.vial_overlay, lastOutput.phantom, 'overlay');
        setStatus('Showing labeled vial overlay');
      } else {
        overlayVisible = !overlayVisible;
        nv.setOpacity(1, overlayVisible ? overlayOpacity : 0);
        setStatus(overlayVisible ? 'Showing labeled vial overlay' : 'Vial overlay hidden');
      }
      return;
    }
    if (stage === 'warped_reference' && result?.file) {
      setViewerView('multiplanar');
      await displayVolumesInViewer(result.file, null, null, 'warped');
      setStatus(`Viewing ${result.file.name}`);
      return;
    }
    setViewerView('report');
    setStatus(`Viewing Phantom QA report (${result.file.name})`);
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function clearResults() {
  lastOutput = null;
  results.render();
  $('outputSection').open = false;
  renderPhantomReport($('report'), null);
}

function clearSession({ cancelPending = true } = {}) {
  activeRunToken += 1;
  cancelActiveWork();
  exampleControl.cancel();
  loadedSession = [];
  loadedSourceFiles = [];
  sessionPlan = null;
  viewerDisplayKind = 'base';
  clearResults();
  $('fileInfo').hidden = true;
  $('fileInfo').textContent = '';
  $('sessionActions').hidden = true;
  $('dropZone').classList.remove('has-files');
  $('runButton').disabled = true;
  $('seriesList').replaceChildren();
  $('emptyState').hidden = currentView === 'report';
  if (viewerReady) {
    try {
      nv.loadVolumes([]);
    } catch { /* ignore */ }
  }
  $('imageInput').dispatchEvent(new CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending } }));
  progress.reset('Drag and drop files');
  setStatus('Drag and drop files');
}

function inferPhantomFromNames(items) {
  const joined = items.map((i) => `${i.relativePath || ''} ${i.name}`).join(' ');
  if (/\bPET\b|NEMA/i.test(joined)) return 'PET';
  if (/\bSPIRIT\b/i.test(joined)) return 'SPIRIT';
  if (/\b120E\b/i.test(joined)) return '120E';
  return null;
}

async function loadSessionFiles(filesPromise, { signal, phantomOverride = null } = {}) {
  if (currentRun) {
    activeRunToken += 1;
    cancelActiveWork();
  }
  if (loadingController) {
    throw new Error('A session is still loading. Wait or cancel, then retry.');
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', onAbort, { once: true });
  loadingController = controller;
  const loadToken = ++activeRunToken;
  $('imageInput').disabled = true;
  exampleControl.setDisabled(true);
  $('runButton').disabled = true;
  progress.begin('Importing phantom session…', { cancellable: true });
  setStatus('Importing phantom session…');

  try {
    const rawFiles = Array.from(await filesPromise);
    controller.signal.throwIfAborted();
    if (!rawFiles.length) {
      throw new Error('Choose one or more NIfTI or DICOM files.');
    }

    const seriesList = await readImageSeries(rawFiles, {
      signal: controller.signal,
      anonymizeSidecar: true,
    });
    controller.signal.throwIfAborted();
    if (!seriesList.length) {
      throw new Error('No readable NIfTI or DICOM image series were found.');
    }

    const decodedEntries = [];
    for (let i = 0; i < seriesList.length; i += 1) {
      const { image, sidecar } = seriesList[i];
      const rawBytes = new Uint8Array(await image.arrayBuffer());
      controller.signal.throwIfAborted();
      const inflated = await gunzipBytes(rawBytes);
      const header = decodeNiftiHeader(inflated);
      decodedEntries.push({
        id: `series-${i}`,
        file: image,
        name: image.name,
        relativePath: image.webkitRelativePath || image.name,
        bytes: rawBytes,
        sidecar,
        dims: header.dims,
        pixdim: header.pixdim.slice(1, 4).map((v) => Number(v.toFixed(3))),
      });
    }

    if (loadToken !== activeRunToken) {
      return null;
    }

    const detectedPhantom = phantomOverride || inferPhantomFromNames(decodedEntries);
    if (detectedPhantom && detectedPhantom !== $('phantomSelect').value) {
      $('phantomSelect').value = detectedPhantom;
      updatePhantomControls();
    }

    loadedSession = decodedEntries;
    loadedSourceFiles = rawFiles;
    sessionPlan = buildSessionPlan(loadedSession, $('phantomSelect').value);
    clearResults();
    renderSeriesEditor();

    const ref = sessionPlan.reference || sessionPlan.items[0];
    const summaryParts = [
      `${loadedSession.length} series`,
      `ref: ${ref.name} (${ref.dims.slice(0, 3).join('×')})`,
    ];
    if (sessionPlan.irSeries.length) summaryParts.push(`${sessionPlan.irSeries.length} IR`);
    if (sessionPlan.teSeries.length) summaryParts.push(`${sessionPlan.teSeries.length} TE`);
    if (sessionPlan.adcSeries.length) summaryParts.push(`${sessionPlan.adcSeries.length} ADC`);

    $('fileInfo').textContent = summaryParts.join(' · ');
    $('fileInfo').hidden = false;
    $('sessionActions').hidden = false;
    $('dropZone').classList.add('has-files');
    $('emptyState').hidden = true;
    $('seriesConfigSection').open = sessionPlan.items.length > 1 || sessionPlan.warnings.length > 0;
    $('imageInput').dispatchEvent(new CustomEvent('nd-files', { bubbles: true, detail: { files: loadedSourceFiles } }));

    const refEntry = loadedSession.find((e) => e.id === ref.id) || loadedSession[0];
    await displayVolumesInViewer(refEntry.file, null, null, 'base');
    if (loadToken !== activeRunToken) {
      return null;
    }
    progress.reset('Ready');
    setStatus(`Loaded ${summaryParts.join(' · ')}`);
    for (const w of sessionPlan.warnings) {
      log.log(w, 'warning');
    }
    return loadedSession;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    loadingController = null;
    $('imageInput').disabled = false;
    exampleControl.setDisabled(false);
    $('runButton').disabled = loadedSession.length === 0 || currentRun;
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

function runImagingWorker(payload) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./workers/phantom-worker.js', import.meta.url), { type: 'module' });
    activeImagingWorker = worker;
    activeJobReject = reject;
    const id = ++jobSeq;

    worker.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'log') {
        log.log(msg.message, msg.level || 'info');
      } else if (msg.type === 'progress') {
        progress.setProgress(msg.fraction);
        $('statusText').textContent = msg.message;
      } else if (msg.type === 'result' && msg.id === id) {
        activeImagingWorker = null;
        activeJobReject = null;
        worker.terminate();
        resolve(msg.result);
      } else if (msg.type === 'error' && msg.id === id) {
        activeImagingWorker = null;
        activeJobReject = null;
        worker.terminate();
        reject(new Error(msg.error));
      }
    };
    worker.onerror = (err) => {
      activeImagingWorker = null;
      activeJobReject = null;
      worker.terminate();
      reject(new Error(err.message || 'Phantom imaging worker failed.'));
    };

    worker.postMessage({ type: 'run', id, payload });
  });
}

function runPyodideWorker(payload) {
  return new Promise((resolve, reject) => {
    if (!activePyodideWorker) {
      activePyodideWorker = new Worker(new URL('./workers/pyodide-worker.js', import.meta.url), { type: 'module' });
    }
    const worker = activePyodideWorker;
    activeJobReject = reject;
    const id = ++jobSeq;

    const cleanup = () => {
      worker.onmessage = null;
      worker.onerror = null;
      activeJobReject = null;
    };
    worker.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'log') {
        log.log(msg.message, msg.level || 'info');
      } else if (msg.type === 'result' && msg.id === id) {
        cleanup();
        resolve(msg.result);
      } else if (msg.type === 'error' && msg.id === id) {
        cleanup();
        worker.terminate();
        activePyodideWorker = null;
        reject(new Error(msg.error));
      }
    };
    worker.onerror = (err) => {
      cleanup();
      worker.terminate();
      activePyodideWorker = null;
      reject(new Error(err.message || 'Pyodide analytics worker failed.'));
    };
    worker.postMessage({ type: 'analyze', id, payload });
  });
}

function cancelActiveWork() {
  loadingController?.abort();
  if (activeImagingWorker) {
    activeImagingWorker.terminate();
    activeImagingWorker = null;
  }
  if (activePyodideWorker) {
    activePyodideWorker.terminate();
    activePyodideWorker = null;
  }
  if (activeJobReject) {
    const reject = activeJobReject;
    activeJobReject = null;
    const err = new Error('Processing cancelled');
    err.name = 'AbortError';
    reject(err);
  }
}

function buildAnalyticsInput(phantomId, seriesStats) {
  // Guard: exclude 4D volumes (ambiguous per-frame timing) and unconfirmed ambiguous times from relaxometry fits.
  const eligible = (role) =>
    seriesStats
      .filter((s) => s.role === role && s.totalVolumes === 1 && !s.ambiguous && Number.isFinite(s.paramMs) && s.paramMs > 0)
      .sort((a, b) => a.paramMs - b.paramMs);

  const irEntries = eligible('ir');
  const teEntries = eligible('te');
  const adcEntry = seriesStats.find((s) => s.role === 'adc' && s.volumeIndex === 0);

  const distinctCount = (entries) => new Set(entries.map((e) => Math.round(e.paramMs * 1e6) / 1e6)).size;

  const packRelaxometry = (entries, metric) => {
    if (!entries.length) return null;
    const ref = loadCalibrationReference(phantomId, metric);
    const vialNames = ref?.vials || entries[0].rows.filter((r) => r.vial.toLowerCase() !== 'noise').map((r) => r.vial);
    return {
      times: entries.map((e) => e.paramMs),
      vials: vialNames.map((vial) => ({
        vial,
        means: entries.map((e) => e.rows.find((r) => r.vial.toUpperCase() === vial.toUpperCase())?.mean ?? NaN),
        stds: entries.map((e) => e.rows.find((r) => r.vial.toUpperCase() === vial.toUpperCase())?.std ?? NaN),
      })),
    };
  };

  return {
    phantom: phantomId,
    calibration: getCalibrationBundle(),
    ir: distinctCount(irEntries) >= 3 ? packRelaxometry(irEntries, 'T1') : null,
    te: distinctCount(teEntries) >= 2 ? packRelaxometry(teEntries, 'T2') : null,
    adc: adcEntry ? { seriesName: adcEntry.name, volumeIndex: adcEntry.volumeIndex, vials: adcEntry.rows } : null,
  };
}

function renderReportFromLastOutput() {
  if (!lastOutput) return;
  renderPhantomReport($('report'), lastOutput, {
    onTempChange: (temp) => {
      lastOutput.referenceTemperatureC = temp;
      $('referenceTemp').value = String(temp);
      refreshTemperatureDependentArtifacts(lastOutput);
      renderReportFromLastOutput();
    },
    onSeriesChange: (idx) => {
      lastOutput.selectedSeriesIdx = idx;
      renderReportFromLastOutput();
    },
  });
}

async function runPhantomQa() {
  if (!loadedSession.length || currentRun) return null;

  // Capture an immutable snapshot of session state and settings so mid-run UI changes cannot mix sessions.
  refreshPlanFromEdits();
  const runToken = ++activeRunToken;
  const phantomId = $('phantomSelect').value;
  const registrationMode = $('registrationMode').value;
  const registrationPreset = $('registrationPreset').value;
  const analyticsEnginePref = $('analyticsEngine').value;
  const petMaskThreshold = Number($('petMaskThreshold').value) || 0.15;
  const referenceTemperatureC = Number($('referenceTemp').value) || 20;
  const planSnapshot = {
    ...sessionPlan,
    items: sessionPlan.items.map((item) => ({ ...item })),
    warnings: [...sessionPlan.warnings],
  };
  const refIndex = Math.max(0, planSnapshot.items.findIndex((i) => i.id === planSnapshot.referenceId));
  const refEntrySnapshot = loadedSession.find((e) => e.id === planSnapshot.items[refIndex]?.id) || loadedSession[0];
  const seriesSnapshot = planSnapshot.items.map((item) => {
    const loaded = loadedSession.find((e) => e.id === item.id);
    return {
      id: item.id,
      name: item.name,
      role: item.role,
      ambiguous: Boolean(item.ambiguous),
      paramMs: item.paramMs,
      bytes: loaded.bytes,
    };
  });
  const spec = getPhantomSpec(phantomId);

  currentRun = true;
  $('runButton').disabled = true;
  $('imageInput').disabled = true;
  $('phantomSelect').disabled = true;
  exampleControl.setDisabled(true);
  progress.begin(`Running ${spec.id} phantom QA…`, { cancellable: true });
  setStatus(`Running ${spec.id} phantom QA…`);

  try {
    const baseUrl = new URL('./', window.location.href).href;
    const imagingResult = await runImagingWorker({
      baseUrl,
      phantomId: spec.id,
      registrationMode,
      registrationPreset,
      petMaskThreshold,
      referenceIndex: refIndex,
      series: seriesSnapshot,
    });
    if (runToken !== activeRunToken) return null;

    const analyticsInput = buildAnalyticsInput(spec.id, imagingResult.seriesStats);
    const needsFitting = Boolean(analyticsInput.ir || analyticsInput.te || analyticsInput.adc);
    let analytics = {
      engine: 'none',
      t1Fits: [],
      t2Fits: [],
      temperature: { estimates: [], consensus: null, detectedUnit: null, scaleTo1e3: 1 },
    };

    if (needsFitting) {
      progress.setProgress(0.93);
      if (analyticsEnginePref === 'js') {
        $('statusText').textContent = 'Running relaxometry and calibration fits (JavaScript)…';
        analytics = runJsAnalytics(analyticsInput);
      } else {
        $('statusText').textContent = 'Running SciPy relaxometry and calibration in Pyodide…';
        try {
          analytics = await runPyodideWorker(analyticsInput);
        } catch (pyErr) {
          if (analyticsEnginePref === 'pyodide' || pyErr?.name === 'AbortError' || runToken !== activeRunToken) {
            throw pyErr;
          }
          log.log(`Pyodide unavailable (${pyErr.message}); using built-in JavaScript fitter.`, 'warning');
          analytics = runJsAnalytics(analyticsInput);
        }
      }
    }
    if (runToken !== activeRunToken) return null;

    const runWarnings = [...planSnapshot.warnings, ...(imagingResult.coverageWarnings || [])];
    if (analytics.temperature?.estimates?.length && !analytics.temperature.consensus) {
      runWarnings.push(
        `No ADC vials fell within calibration range (detected unit: ${analytics.temperature.detectedUnit}); check ADC map scaling and alignment.`,
      );
    }

    const stem = stripNiftiExtension(refEntrySnapshot.name);
    const vialOverlayFile = new File([imagingResult.subjectVialAtlasGz], `${stem}_${spec.id}_vial_labels.nii.gz`, {
      type: 'application/gzip',
    });
    const warpedRefFile = imagingResult.warpedReferenceGz
      ? new File([imagingResult.warpedReferenceGz], `${stem}_in_${spec.id}_template.nii.gz`, { type: 'application/gzip' })
      : null;
    const statsCsvFile = new File([buildVialStatsCsv(imagingResult.seriesStats)], `${stem}_${spec.id}_vial_stats.csv`, {
      type: 'text/csv',
    });
    const tempCsvFile = analytics.temperature?.estimates?.length
      ? new File([buildTemperatureCsv(analytics.temperature.estimates)], `${stem}_${spec.id}_adc_temperature.csv`, { type: 'text/csv' })
      : null;

    const output = {
      phantom: spec.id,
      stem,
      refFile: refEntrySnapshot.file,
      registrationMode,
      registrationPreset,
      petMaskThreshold,
      planSnapshot,
      seriesStats: imagingResult.seriesStats,
      analytics,
      referenceTemperatureC,
      selectedSeriesIdx: 0,
      warnings: runWarnings,
      artifacts: {
        vial_overlay: vialOverlayFile,
        warped_reference: warpedRefFile,
        vial_stats: statsCsvFile,
        t1_fits: null,
        t2_fits: null,
        temperature: tempCsvFile,
        qa_report: null,
      },
    };
    lastOutput = output;
    refreshTemperatureDependentArtifacts(output);

    $('outputSection').open = true;
    renderReportFromLastOutput();

    overlayVisible = true;
    await displayVolumesInViewer(refEntrySnapshot.file, vialOverlayFile, spec.id, 'overlay');
    if (runToken !== activeRunToken) return null;

    progress.end(`${spec.id} QA complete`);
    setStatus(`${spec.id} QA complete — inspect vial overlay or open Report tab`);
    return output;
  } catch (error) {
    if (error?.name === 'AbortError' || runToken !== activeRunToken) {
      progress.reset('Cancelled');
      setStatus('Processing cancelled');
      return null;
    }
    progress.end(error.message || 'Phantom QA failed', { success: false });
    setStatus(error.message || 'Phantom QA failed', true);
    throw error;
  } finally {
    if (runToken === activeRunToken) {
      currentRun = false;
      $('runButton').disabled = loadedSession.length === 0;
      $('imageInput').disabled = false;
      $('phantomSelect').disabled = false;
      exampleControl.setDisabled(false);
      progress.setCancellable(false);
    }
  }
}

function importFiles(files, options = {}) {
  exampleControl.cancel();
  return loadSessionFiles(files, options).catch((error) => {
    setStatus(error.name === 'AbortError' ? 'Loading cancelled' : error.message, error.name !== 'AbortError');
  });
}

$('cancelButton').onclick = () => {
  activeRunToken += 1;
  exampleControl.cancel();
  cancelActiveWork();
};

$('clearSessionBtn').onclick = () => clearSession({ cancelPending: true });

$('phantomSelect').addEventListener('change', () => {
  updatePhantomControls();
  refreshPlanFromEdits({ resetRoles: true });
});

$('imageInput').addEventListener('change', (event) => {
  const files = Array.from(event.target.files || []);
  event.target.value = '';
  if (files.length) void importFiles(Promise.resolve(files));
});

$('imageInput').addEventListener('nd-replace', () => {
  clearSession({ cancelPending: false });
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: setStatus,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    if (example.parameters?.registrationMode) {
      $('registrationMode').value = example.parameters.registrationMode;
    }
    if (example.parameters?.registrationPreset) {
      $('registrationPreset').value = example.parameters.registrationPreset;
    }
    await loadSessionFiles(Promise.resolve(files), {
      signal,
      phantomOverride: example.parameters?.phantom || null,
    });
  },
});
$('exampleControl').replaceWith(exampleControl);

$('runButton').onclick = () => {
  void runPhantomQa().catch(() => {});
};

updatePhantomControls();

registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    'run-qa': async ({ inputs, inputDetails, parameters = {}, signal }) => {
      const onAbort = () => {
        activeRunToken += 1;
        cancelActiveWork();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        if (currentRun) {
          activeRunToken += 1;
          cancelActiveWork();
        }
        if (parameters.phantom) {
          $('phantomSelect').value = parameters.phantom;
          updatePhantomControls();
        }
        if (parameters.registrationMode) $('registrationMode').value = parameters.registrationMode;
        if (parameters.registrationPreset) $('registrationPreset').value = parameters.registrationPreset;
        if (parameters.referenceTemp != null) $('referenceTemp').value = String(parameters.referenceTemp);
        if (parameters.analyticsEngine) $('analyticsEngine').value = parameters.analyticsEngine;
        if (parameters.petMaskThreshold != null) $('petMaskThreshold').value = String(parameters.petMaskThreshold);

        // Preserve paired DICOM/BIDS sidecars returned by automation input preparation.
        const pairedSidecars = inputDetails?.images?.sidecars || [];
        const allFiles = [...inputs.images, ...pairedSidecars];
        await loadSessionFiles(Promise.resolve(allFiles), {
          signal,
          phantomOverride: parameters.phantom || null,
        });
        signal?.throwIfAborted();
        const output = await runPhantomQa();
        if (!output) {
          throw new Error('Phantom QA run was cancelled.');
        }
        const artifacts = [];
        for (const [role, file] of Object.entries(output.artifacts)) {
          if (file) artifacts.push({ role, file });
        }
        return {
          artifacts,
          provenance: {
            method: 'phantomkit-browser-qa',
            phantom: output.phantom,
            upstreamCommit: APP.upstreamCommit,
            analyticsEngine: output.analytics.engine,
            scientificProcessing: true,
          },
        };
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },
  },
});

window.addEventListener('pagehide', () => {
  activeRunToken += 1;
  exampleControl.destroy();
  cancelActiveWork();
});
