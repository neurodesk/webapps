import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './styles.css';
import { NiiVue, MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  applyLabelColormap,
  ProgressManager,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
} from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { createNiivueAdapter, registerAppAutomation, registerViewer } from '@neurodesk/webapp-components/automation';
import { readDiffusionSeries, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import {
  SERIES_ROLES,
  buildQaReportJson,
  buildRelaxometryCsv,
  buildSessionPlan,
  buildSnrCnrCsv,
  buildStandaloneHtmlReport,
  buildTemperatureCsv,
  buildVendorCompareCsv,
  buildVendorComparison,
  buildVialLabelColormap,
  buildVialStatsCsv,
  classifyDwiShells,
  decodeNiftiHeader,
  getCalibrationBundle,
  getPhantomSpec,
  gunzipBytes,
  loadCalibrationReference,
  normalizeQaReportObject,
  parseBvals,
  parseBvecs,
  parsePerFrameTimesMs,
  parsePhantomKitReportDocument,
  parseStrictCalendarDate,
  runJsAnalytics,
  stripNiftiExtension,
} from '@neurodesk/phantomkit';
import { APP } from './config.js';
import { buildReportSectionsHtml, renderPhantomReport } from './report-view.js';
import {
  VIEWER_TABS,
  createViewerViewController,
  resolveResultViewAction,
  setOverlayOpacity,
} from './viewer-layout.js';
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
  backgroundColor: [0, 0, 0, 1],
  is3DCrosshairVisible: true,
  sliceType: SLICE_TYPE.MULTIPLANAR,
  multiplanarType: MULTIPLANAR_TYPE.GRID,
  showRender: SHOW_RENDER.ALWAYS,
});

let viewerReady = false;
let viewerDisplayKind = 'base';
let overlayOpacity = 0.65;
let overlayVisible = true;
let loadedSession = [];
let loadedSourceFiles = [];
let sessionPlan = null;
let activeQaRunToken = null;
let activeRunToken = 0;
let lastOutput = null;
let loadingController = null;
let activeImagingWorker = null;
let activePyodideWorker = null;
let activeJobReject = null;
let jobSeq = 0;

const multiSessionState = {
  importedSessions: [],
  metric: 'T1',
  selectedSessionIds: null,
  selectedVial: 'ALL',
  visibleLongitudinalVials: null,
  sectionOpen: null,
};

function isQaRunning() {
  return activeQaRunToken !== null;
}

function restoreIdleControls() {
  $('runButton').disabled = loadedSession.length === 0 || isQaRunning() || Boolean(loadingController);
  $('imageInput').disabled = isQaRunning() || Boolean(loadingController);
  $('phantomSelect').disabled = isQaRunning();
  exampleControl.setDisabled(isQaRunning() || Boolean(loadingController));
  if (!isQaRunning() && !loadingController) {
    progress.setCancellable(false);
  }
}

function getCombinedMultiSessions() {
  const list = [];
  if (lastOutput?.normalizedSession) {
    list.push(lastOutput.normalizedSession);
  }
  for (const s of multiSessionState.importedSessions) {
    list.push(s);
  }
  return list;
}

const viewerViewController = createViewerViewController({
  nv,
  isViewerReady: () => viewerReady,
  hasLoadedSession: () => loadedSession.length > 0,
  setReportHidden: (hidden) => {
    $('report').hidden = hidden;
  },
  setCanvasHidden: (hidden) => {
    $('gl1').hidden = hidden;
  },
  setEmptyStateHidden: (hidden) => {
    $('emptyState').hidden = hidden;
  },
  renderReport: () => renderReportView(),
  setActiveTab: (viewId) => toolbar.setActive(viewId),
});

function setViewerView(viewId) {
  viewerViewController.setView(viewId);
}

const toolbar = createViewerToolbar({
  contrast: true,
  overlay: {
    label: 'Vials',
    value: overlayOpacity,
    onChange: (val) => {
      overlayOpacity = val;
      if (viewerReady) {
        void setOverlayOpacity(nv, overlayVisible ? overlayOpacity : 0).catch((error) => {
          log.log(`Overlay opacity update failed: ${error?.message || error}`, 'warning');
        });
      }
    },
  },
  colormap: false,
  download: false,
  screenshot: false,
  views: VIEWER_TABS.map(([id, label], index) => ({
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
    viewerViewController.applyCurrentLayout();
    nv.createExtensionContext().on('locationChange', (event) => {
      $('location').textContent = event?.detail?.string || '';
    });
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
  $('rayleighField').hidden = isPet;

  const tempSet = new Set();
  let defaultTemp = '20';
  for (const metric of ['T1', 'T2', 'ADC']) {
    const ref = loadCalibrationReference(phantomId, metric);
    if (ref?.defaultTemp != null && defaultTemp === '20') defaultTemp = String(ref.defaultTemp);
    for (const t of ref?.temperatures || []) tempSet.add(String(t));
  }
  const temps = Array.from(tempSet).sort((a, b) => Number(a) - Number(b));
  if (temps.length) {
    const prev = $('referenceTemp').value;
    $('referenceTemp').replaceChildren();
    for (const t of temps) {
      const opt = document.createElement('option');
      opt.value = t;
      opt.textContent = `${t} °C`;
      $('referenceTemp').append(opt);
    }
    $('referenceTemp').value = temps.includes(prev) ? prev : defaultTemp;
  }
}

function updateDwiShellControls() {
  const dwiItems = (sessionPlan?.items || []).filter((i) => i.role === 'dwi' && Array.isArray(i.bvals) && i.bvals.length >= 2);
  if (!dwiItems.length) {
    $('dwiShellField').hidden = true;
    $('dwiPreprocField').hidden = true;
    $('dwiCoregT1Row').hidden = true;
    $('dwiShellSelect').replaceChildren(new Option('All shells', 'all', true, true));
    return;
  }
  // Offer only b-value shells common to ALL loaded DWI series (plus 'all') so no series aborts on a missing shell.
  let commonShells = null;
  for (const item of dwiItems) {
    const itemShells = new Set(classifyDwiShells(item.bvals).shells.map((s) => s.bValue));
    commonShells = commonShells === null ? itemShells : new Set([...commonShells].filter((b) => itemShells.has(b)));
  }
  const prev = $('dwiShellSelect').value || 'all';
  $('dwiShellSelect').replaceChildren(new Option('All shells', 'all'));
  for (const b of Array.from(commonShells || []).sort((a, bVal) => a - bVal)) {
    $('dwiShellSelect').append(new Option(`b = ${b} s/mm²`, String(b)));
  }
  $('dwiShellSelect').value = Array.from($('dwiShellSelect').options).some((o) => o.value === prev) ? prev : 'all';
  $('dwiShellField').hidden = false;
  $('dwiPreprocField').hidden = false;
  const refIsT1 = Boolean(sessionPlan?.reference && sessionPlan.reference.role === 'reference');
  $('dwiCoregT1Row').hidden = !refIsT1;
  if (!refIsT1) {
    $('dwiCoregT1').checked = false;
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
        item.paramTimesMs = null;
        item.ambiguous = false;
      }
      refreshPlanFromEdits();
    });
    controls.append(roleSel);

    if (item.role === 'ir' || item.role === 'te') {
      const nFrames = item.dims?.[3] || 1;
      if (nFrames > 1) {
        const listInput = document.createElement('input');
        listInput.type = 'text';
        listInput.placeholder = `${nFrames} ${item.role === 'ir' ? 'TI' : 'TE'} ms, comma-separated`;
        listInput.setAttribute('aria-label', `${item.role.toUpperCase()} per-frame values in ms for ${item.name}`);
        if (Array.isArray(item.paramTimesMs) && item.paramTimesMs.length) {
          listInput.value = item.paramTimesMs.join(', ');
        }
        listInput.addEventListener('change', () => {
          const parsed = parsePerFrameTimesMs(listInput.value);
          item.paramTimesMs = parsed && parsed.length === nFrames ? parsed : null;
          item.paramMs = item.paramTimesMs ? item.paramTimesMs[0] : null;
          item.ambiguous = false;
          item.paramSource = 'manual';
          refreshPlanFromEdits();
        });
        controls.append(listInput);
      } else {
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
          item.paramTimesMs = null;
          item.ambiguous = false;
          item.paramSource = 'manual';
          refreshPlanFromEdits();
        });
        controls.append(numInput);
      }
    }

    row.append(label, controls);
    host.append(row);
  }
}

function refreshPlanFromEdits({ resetRoles = false } = {}) {
  if (!loadedSession.length) {
    sessionPlan = null;
    $('seriesList').replaceChildren();
    updateDwiShellControls();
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
        paramTimesMs: prev?.paramTimesMs,
        paramSource: prev?.paramSource,
        ambiguous: prev?.ambiguous,
      };
    }),
    $('phantomSelect').value,
  );
  updateDwiShellControls();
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
      await applyLabelColormap(nv, 1, buildVialLabelColormap(phantomId));
      await setOverlayOpacity(nv, overlayVisible ? overlayOpacity : 0);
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

function computeVendorComparisonsForOutput(output) {
  const comps = [];
  const temp = output.referenceTemperatureC;
  const activeMeasure = output.measure === 'median' ? 'median' : 'mean';
  const vendorAdc = output.seriesStats.filter((s) => s.role === 'vendor_adc' && s.volumeIndex === 0);
  const vendorT1 = output.seriesStats.filter((s) => s.role === 'vendor_t1' && s.volumeIndex === 0);
  const vendorT2 = output.seriesStats.filter((s) => s.role === 'vendor_t2' && s.volumeIndex === 0);

  if (vendorAdc.length) {
    const pkAdc = output.seriesStats.find((s) => s.role === 'adc' && s.volumeIndex === 0);
    const comp = buildVendorComparison({
      phantom: output.phantom,
      mapType: 'ADC',
      phantomkitRows: pkAdc?.rows || null,
      phantomkitComputed: Boolean(pkAdc?.computed),
      vendorSeriesList: vendorAdc,
      referenceTemp: temp,
      measure: activeMeasure,
    });
    if (comp) comps.push(comp);
  }
  if (vendorT1.length) {
    const comp = buildVendorComparison({
      phantom: output.phantom,
      mapType: 'T1',
      phantomkitFits: output.analytics.t1Fits,
      phantomkitFitsMedian: output.analytics.t1FitsMedian,
      vendorSeriesList: vendorT1,
      referenceTemp: temp,
      measure: activeMeasure,
    });
    if (comp) comps.push(comp);
  }
  if (vendorT2.length) {
    const comp = buildVendorComparison({
      phantom: output.phantom,
      mapType: 'T2',
      phantomkitFits: output.analytics.t2Fits,
      phantomkitFitsMedian: output.analytics.t2FitsMedian,
      vendorSeriesList: vendorT2,
      referenceTemp: temp,
      measure: activeMeasure,
    });
    if (comp) comps.push(comp);
  }
  return comps;
}

function buildResultMapForOutput(output) {
  const resultMap = {
    vial_overlay: { description: `Vial atlas overlay (${output.phantom})`, file: output.artifacts.vial_overlay },
  };
  if (output.artifacts.warped_reference) {
    resultMap.warped_reference = { description: 'Registered scan (template space)', file: output.artifacts.warped_reference };
  }
  if (output.artifacts.template_scanner_space) {
    resultMap.template_scanner_space = { description: 'Template in scanner space (NIfTI)', file: output.artifacts.template_scanner_space };
  }
  if (output.artifacts.t1_in_dwi) {
    resultMap.t1_in_dwi = { description: 'T1 coregistered to DWI (NIfTI)', file: output.artifacts.t1_in_dwi };
  }
  if (output.artifacts.vial_overlay_dwi) {
    resultMap.vial_overlay_dwi = { description: `Vial atlas in DWI space (${output.phantom})`, file: output.artifacts.vial_overlay_dwi };
  }
  if (output.artifacts.dwi_preproc) {
    resultMap.dwi_preproc = { description: 'Preprocessed DWI (NIfTI)', file: output.artifacts.dwi_preproc };
  }
  if (output.artifacts.n4_bias_field) {
    resultMap.n4_bias_field = { description: 'ANTs N4 bias field (NIfTI)', file: output.artifacts.n4_bias_field };
  }
  if (output.artifacts.computed_adc) {
    resultMap.computed_adc = { description: 'Computed DWI ADC map (NIfTI)', file: output.artifacts.computed_adc };
  }
  if (output.artifacts.computed_fa) {
    resultMap.computed_fa = { description: 'Computed DWI FA map (NIfTI)', file: output.artifacts.computed_fa };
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
  if (output.artifacts.snr_cnr) {
    resultMap.snr_cnr = { description: 'SNR, b0-diff SNR & CNR (CSV)', file: output.artifacts.snr_cnr };
  }
  if (output.artifacts.vendor_compare) {
    resultMap.vendor_compare = { description: 'Vendor map comparison (CSV)', file: output.artifacts.vendor_compare };
  }
  resultMap.qa_report = { description: 'Complete QA report (JSON)', file: output.artifacts.qa_report };
  resultMap.qa_report_html = { description: 'Interactive QA report (HTML)', file: output.artifacts.qa_report_html };
  return resultMap;
}

function refreshReportDerivedArtifacts(output) {
  const tempKey = String(output.referenceTemperatureC);
  const t1Ref = loadCalibrationReference(output.phantom, 'T1');
  const t2Ref = loadCalibrationReference(output.phantom, 'T2');
  const stem = output.stem;

  output.vendorComparisons = computeVendorComparisonsForOutput(output);

  const activeT1 = output.measure === 'median' && output.analytics.t1FitsMedian?.length ? output.analytics.t1FitsMedian : output.analytics.t1Fits;
  const activeT2 = output.measure === 'median' && output.analytics.t2FitsMedian?.length ? output.analytics.t2FitsMedian : output.analytics.t2Fits;

  output.artifacts.t1_fits = activeT1?.length
    ? new File([buildRelaxometryCsv(activeT1, 'T1', t1Ref?.valuesByTemp?.[tempKey])], `${stem}_${output.phantom}_t1_fits.csv`, { type: 'text/csv' })
    : null;
  output.artifacts.t2_fits = activeT2?.length
    ? new File([buildRelaxometryCsv(activeT2, 'T2', t2Ref?.valuesByTemp?.[tempKey])], `${stem}_${output.phantom}_t2_fits.csv`, { type: 'text/csv' })
    : null;
  output.artifacts.vendor_compare = output.vendorComparisons.length
    ? new File([buildVendorCompareCsv(output.vendorComparisons)], `${stem}_${output.phantom}_vendor_compare.csv`, { type: 'text/csv' })
    : null;

  const reportJson = buildQaReportJson({
    phantom: output.phantom,
    appVersion: APP.version,
    analyticsEngine: output.analytics.engine,
    registrationMode: output.registrationMode,
    registrationPreset: output.registrationPreset,
    petMaskThreshold: output.petMaskThreshold,
    rayleighCorrection: output.rayleighCorrection,
    scanDate: output.scanDate,
    referenceSeries: output.refFile?.name || null,
    referenceTemperatureC: output.referenceTemperatureC,
    seriesPlan: output.planSnapshot,
    seriesStats: output.seriesStats,
    analytics: output.analytics,
    dwiSummary: output.dwiSummary,
    dwiPreprocessing: output.dwiPreprocessing,
    snrCnr: output.snrCnr,
    rawSnrCnr: output.rawSnrCnr,
    diffSnr: output.diffSnr,
    rawDiffSnr: output.rawDiffSnr,
    vendorComparisons: output.vendorComparisons,
    templateSimilarity: output.templateSimilarity || null,
    warnings: output.warnings,
  });
  output.artifacts.qa_report = new File([reportJson], `${stem}_${output.phantom}_qa_report.json`, {
    type: 'application/json',
  });
  output.normalizedSession = normalizeQaReportObject(JSON.parse(reportJson), output.artifacts.qa_report.name);

  const trustedSectionsHtml = buildReportSectionsHtml(output);
  const htmlDoc = buildStandaloneHtmlReport({
    reportJson,
    title: `PhantomKit QA Report — ${output.phantom} (${stem})`,
    trustedSectionsHtml,
  });
  output.artifacts.qa_report_html = new File([htmlDoc], `${stem}_${output.phantom}_qa_report.html`, {
    type: 'text/html',
  });

  results.render(buildResultMapForOutput(output));
}

const results = createResultList({
  element: $('resultList'),
  onView: async (stage, result) => {
    const action = resolveResultViewAction(stage, {
      currentView: viewerViewController.getCurrentView(),
      viewerDisplayKind,
      viewerReady,
      volumeCount: nv.volumes.length,
      hasFile: Boolean(result?.file),
      hasOutput: Boolean(lastOutput),
    });
    if (action.kind === 'reload-vial-overlay') {
      if (action.switchToMultiplanar) setViewerView('multiplanar');
      overlayVisible = true;
      await displayVolumesInViewer(lastOutput.refFile, lastOutput.artifacts.vial_overlay, lastOutput.phantom, 'overlay');
      setStatus('Showing labeled vial overlay');
      return;
    }
    if (action.kind === 'toggle-vial-overlay') {
      if (action.switchToMultiplanar) setViewerView('multiplanar');
      overlayVisible = !overlayVisible;
      await setOverlayOpacity(nv, overlayVisible ? overlayOpacity : 0);
      setStatus(overlayVisible ? 'Showing labeled vial overlay' : 'Vial overlay hidden');
      return;
    }
    if (action.kind === 'view-dwi-overlay') {
      setViewerView('multiplanar');
      overlayVisible = true;
      const base = lastOutput.artifacts.t1_in_dwi || lastOutput.artifacts.computed_adc || lastOutput.refFile;
      await displayVolumesInViewer(base, result.file, lastOutput.phantom, 'vial_overlay_dwi');
      setStatus('Showing DWI-space labeled vial overlay');
      return;
    }
    if (action.kind === 'view-with-overlay') {
      setViewerView('multiplanar');
      overlayVisible = true;
      const overlay = lastOutput.artifacts.vial_overlay_dwi || lastOutput.artifacts.vial_overlay;
      await displayVolumesInViewer(result.file, overlay, lastOutput.phantom, stage);
      setStatus(`Viewing ${result.file.name} with vial overlay`);
      return;
    }
    if (action.kind === 'view-volume') {
      setViewerView('multiplanar');
      await displayVolumesInViewer(result.file, null, null, stage);
      setStatus(`Viewing ${result.file.name}`);
      return;
    }
    setViewerView('report');
    setStatus(`Viewing Phantom QA report (${result.file.name})`);
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function renderReportView() {
  const combinedSessions = getCombinedMultiSessions();
  const refTempRaw = lastOutput?.referenceTemperatureC ?? ($('referenceTemp').value !== '' ? Number($('referenceTemp').value) : 20);
  renderPhantomReport($('report'), lastOutput, {
    multiSessionState: {
      sessions: combinedSessions,
      metric: multiSessionState.metric,
      selectedSessionIds: multiSessionState.selectedSessionIds,
      selectedVial: multiSessionState.selectedVial,
      visibleLongitudinalVials: multiSessionState.visibleLongitudinalVials,
      referenceTemp: refTempRaw,
      sectionOpen: multiSessionState.sectionOpen,
    },
    onVendorSeriesToggle: (hiddenSet) => {
      if (!lastOutput) return;
      lastOutput.hiddenVendorSeries = hiddenSet;
      renderReportView();
    },
    onViewSeriesInViewer: async (seriesId, seriesName) => {
      if (!lastOutput) return;
      const entry =
        loadedSession.find((e) => seriesId && e.id === seriesId) ||
        loadedSession.find((e) => e.name === seriesName || stripNiftiExtension(e.name) === stripNiftiExtension(seriesName));
      if (!entry?.file) return;
      setViewerView('multiplanar');
      overlayVisible = true;
      await displayVolumesInViewer(entry.file, lastOutput.artifacts.vial_overlay, lastOutput.phantom, `series:${entry.id}`);
      setStatus(`Viewing ${entry.name} with vial overlay`);
    },
    onSnrContrastChange: (idx) => {
      if (!lastOutput) return;
      lastOutput.selectedSnrContrastIdx = idx;
      renderReportView();
    },
    onTempChange: (temp) => {
      if (!lastOutput) return;
      lastOutput.referenceTemperatureC = temp;
      $('referenceTemp').value = String(temp);
      refreshReportDerivedArtifacts(lastOutput);
      renderReportView();
    },
    onSeriesChange: (idx) => {
      if (!lastOutput) return;
      lastOutput.selectedSeriesIdx = idx;
      renderReportView();
    },
    onMeasureChange: (measure) => {
      if (!lastOutput) return;
      lastOutput.measure = measure;
      refreshReportDerivedArtifacts(lastOutput);
      renderReportView();
    },
    onErrModeChange: (errMode) => {
      if (!lastOutput) return;
      lastOutput.errMode = errMode;
      refreshReportDerivedArtifacts(lastOutput);
      renderReportView();
    },
    onCnrChange: (v1, v2) => {
      if (!lastOutput) return;
      lastOutput.cnrVial1 = v1;
      lastOutput.cnrVial2 = v2;
      renderReportView();
    },
    onDiffPairChange: (pairKey) => {
      if (!lastOutput) return;
      lastOutput.diffPairKey = pairKey;
      renderReportView();
    },
    onLoadHistoryFiles: async (files) => {
      let added = 0;
      for (const file of files) {
        try {
          const text = await file.text();
          const parsed = parsePhantomKitReportDocument(text, file.name);
          multiSessionState.importedSessions.push(parsed);
          if (multiSessionState.selectedSessionIds instanceof Set) {
            multiSessionState.selectedSessionIds.add(parsed.id);
          }
          added += 1;
        } catch (err) {
          log.log(`Skipped ${file.name}: ${err?.message || err}`, 'warning');
        }
      }
      if (added > 0) {
        multiSessionState.sectionOpen = true;
        setStatus(`Loaded ${added} QA report(s) for multi-session & longitudinal analysis`);
        renderReportView();
      } else {
        setStatus('No valid PhantomKit JSON or HTML reports found', true);
      }
    },
    onHistoryStateChange: (patch, { rerender = true } = {}) => {
      Object.assign(multiSessionState, patch);
      if (rerender) renderReportView();
    },
    onClearHistory: () => {
      multiSessionState.importedSessions = [];
      multiSessionState.selectedSessionIds = null;
      $('longitudinalInput').dispatchEvent(new CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
      renderReportView();
      setStatus('Cleared imported longitudinal reports');
    },
    onDownloadLongitudinalCsv: (csvText, metric) => {
      downloadFile(new File([csvText], `phantomkit_longitudinal_${metric}.csv`, { type: 'text/csv' }));
    },
  });
}

function clearResults() {
  lastOutput = null;
  results.render();
  $('outputSection').open = false;
  renderReportView();
}

function clearSession({ cancelPending = true } = {}) {
  activeRunToken += 1;
  cancelActiveWork();
  exampleControl.cancel();
  loadedSession = [];
  loadedSourceFiles = [];
  sessionPlan = null;
  viewerDisplayKind = 'base';
  $('scanDateInput').value = '';
  clearResults();
  $('fileInfo').hidden = true;
  $('fileInfo').textContent = '';
  $('sessionActions').hidden = true;
  $('dropZone').classList.remove('has-files');
  $('seriesList').replaceChildren();
  updateDwiShellControls();
  $('emptyState').hidden = viewerViewController.getCurrentView() === 'report';
  if (viewerReady) {
    void nv.removeAllVolumes().catch(() => {});
  }
  $('location').textContent = '';
  $('imageInput').dispatchEvent(new CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending } }));
  restoreIdleControls();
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
  if (isQaRunning()) {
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
  restoreIdleControls();
  progress.begin('Importing phantom session…', { cancellable: true });
  setStatus('Importing phantom session…');

  try {
    const rawFiles = Array.from(await filesPromise);
    controller.signal.throwIfAborted();
    if (!rawFiles.length) {
      throw new Error('Choose one or more NIfTI, DICOM, or DWI files.');
    }

    const seriesList = await readDiffusionSeries(rawFiles, {
      signal: controller.signal,
      anonymizeSidecar: true,
    });
    controller.signal.throwIfAborted();
    if (!seriesList.length) {
      throw new Error('No readable NIfTI or DICOM image series were found.');
    }

    const decodedEntries = [];
    for (let i = 0; i < seriesList.length; i += 1) {
      const { image, sidecar, bval, bvec } = seriesList[i];
      const rawBytes = new Uint8Array(await image.arrayBuffer());
      controller.signal.throwIfAborted();
      const inflated = await gunzipBytes(rawBytes);
      const header = decodeNiftiHeader(inflated);

      let bvals = null;
      let bvecs = null;
      if (bval) {
        try {
          bvals = parseBvals(await bval.text());
        } catch (err) {
          log.log(`Ignoring malformed bval for ${image.name}: ${err.message}`, 'warning');
        }
      }
      if (bvec) {
        try {
          bvecs = parseBvecs(await bvec.text());
        } catch (err) {
          log.log(`Ignoring malformed bvec for ${image.name}: ${err.message}`, 'warning');
        }
      }

      decodedEntries.push({
        id: `series-${i}`,
        file: image,
        name: image.name,
        relativePath: image.webkitRelativePath || image.name,
        bytes: rawBytes,
        sidecar,
        bvals,
        bvecs,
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
    // Clear any stale scan date from a previous session; populate only from the new session's sidecar.
    $('scanDateInput').value = sessionPlan.scanDate || '';
    clearResults();
    updateDwiShellControls();
    renderSeriesEditor();

    const ref = sessionPlan.reference || sessionPlan.items[0];
    const summaryParts = [
      `${loadedSession.length} series`,
      `ref: ${ref.name} (${ref.dims.slice(0, 3).join('×')})`,
    ];
    if (sessionPlan.irSeries.length) summaryParts.push(`${sessionPlan.irSeries.length} IR`);
    if (sessionPlan.teSeries.length) summaryParts.push(`${sessionPlan.teSeries.length} TE`);
    if (sessionPlan.dwiSeries.length) summaryParts.push(`${sessionPlan.dwiSeries.length} DWI`);
    if (sessionPlan.adcSeries.length) summaryParts.push(`${sessionPlan.adcSeries.length} ADC`);
    if (sessionPlan.vendorSeries.length) summaryParts.push(`${sessionPlan.vendorSeries.length} vendor`);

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
    if (loadingController === controller) {
      loadingController = null;
    }
    progress.stopTimer();
    restoreIdleControls();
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
        if (activeImagingWorker === worker) activeImagingWorker = null;
        if (activeJobReject === reject) activeJobReject = null;
        worker.terminate();
        resolve(msg.result);
      } else if (msg.type === 'error' && msg.id === id) {
        if (activeImagingWorker === worker) activeImagingWorker = null;
        if (activeJobReject === reject) activeJobReject = null;
        worker.terminate();
        reject(new Error(msg.error));
      }
    };
    worker.onerror = (err) => {
      if (activeImagingWorker === worker) activeImagingWorker = null;
      if (activeJobReject === reject) activeJobReject = null;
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
      if (activeJobReject === reject) activeJobReject = null;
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
        if (activePyodideWorker === worker) activePyodideWorker = null;
        reject(new Error(msg.error));
      }
    };
    worker.onerror = (err) => {
      cleanup();
      worker.terminate();
      if (activePyodideWorker === worker) activePyodideWorker = null;
      reject(new Error(err.message || 'Pyodide analytics worker failed.'));
    };
    worker.postMessage({ type: 'analyze', id, payload });
  });
}

function cancelActiveWork() {
  loadingController?.abort();
  activeQaRunToken = null;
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
  restoreIdleControls();
}

function buildAnalyticsInput(phantomId, seriesStats) {
  const eligible = (role) =>
    seriesStats
      .filter((s) => s.role === role && (s.totalVolumes === 1 || s.hasPerFrameTimes) && !s.ambiguous && Number.isFinite(s.paramMs) && s.paramMs > 0)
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
        medians: entries.map((e) => e.rows.find((r) => r.vial.toUpperCase() === vial.toUpperCase())?.median ?? NaN),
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

async function runPhantomQa() {
  if (!loadedSession.length || isQaRunning()) return null;

  refreshPlanFromEdits();
  const runToken = ++activeRunToken;
  activeQaRunToken = runToken;

  const phantomId = $('phantomSelect').value;
  const registrationMode = $('registrationMode').value;
  const registrationPreset = $('registrationPreset').value;
  const analyticsEnginePref = $('analyticsEngine').value;
  const petMaskThreshold = Number($('petMaskThreshold').value) || 0.15;
  const referenceTemperatureC = $('referenceTemp').value !== '' ? Number($('referenceTemp').value) : 20;
  const rayleighCorrection = Boolean($('rayleighCorrection').checked);
  const dwiShell = $('dwiShellSelect').value || 'all';
  const dwiSteps = [];
  if ($('dwiStepGradcheck').checked) dwiSteps.push('gradcheck');
  if ($('dwiStepDenoise').checked) dwiSteps.push('dwidenoise');
  if ($('dwiStepDegibbs').checked) dwiSteps.push('mrgibbs');
  if ($('dwiStepN4').checked) dwiSteps.push('dwibiascorrect');
  const coregisterT1ToDwi = Boolean($('dwiCoregT1').checked && !$('dwiCoregT1Row').hidden);
  const rawDate = $('scanDateInput').value.trim();
  const validatedDate = rawDate ? parseStrictCalendarDate(rawDate)?.dateStr || null : sessionPlan.scanDate || null;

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
      paramTimesMs: item.paramTimesMs || null,
      sidecar: loaded.sidecar || null,
      bvals: loaded.bvals || null,
      bvecs: loaded.bvecs || null,
      bytes: loaded.bytes,
    };
  });
  const spec = getPhantomSpec(phantomId);

  restoreIdleControls();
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
      rayleighCorrection,
      dwiShell,
      dwiSteps,
      coregisterT1ToDwi,
      referenceIndex: refIndex,
      series: seriesSnapshot,
    });
    if (runToken !== activeRunToken) return null;

    const analyticsInput = buildAnalyticsInput(spec.id, imagingResult.seriesStats);
    const needsFitting = Boolean(analyticsInput.ir || analyticsInput.te || analyticsInput.adc);
    let analytics = {
      engine: 'none',
      t1Fits: [],
      t1FitsMedian: [],
      t2Fits: [],
      t2FitsMedian: [],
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
    const templateScannerFile = imagingResult.templateScannerSpaceGz
      ? new File([imagingResult.templateScannerSpaceGz], `${stem}_${spec.id}_TemplatePhantom_ScannerSpace.nii.gz`, { type: 'application/gzip' })
      : null;
    const t1InDwiFile = imagingResult.t1InDwiGz
      ? new File([imagingResult.t1InDwiGz], `${stem}_T1_in_DWI_space.nii.gz`, { type: 'application/gzip' })
      : null;
    const vialOverlayDwiFile = imagingResult.dwiVialAtlasGz
      ? new File([imagingResult.dwiVialAtlasGz], `${stem}_${spec.id}_vial_labels_in_DWI.nii.gz`, { type: 'application/gzip' })
      : null;
    const dwiPreprocFile = imagingResult.dwiPreprocGz
      ? new File([imagingResult.dwiPreprocGz], `${stem}_${spec.id}_DWI_preproc.nii.gz`, { type: 'application/gzip' })
      : null;
    const n4BiasFile = imagingResult.n4BiasFieldGz
      ? new File([imagingResult.n4BiasFieldGz], `${stem}_${spec.id}_N4_bias_field.nii.gz`, { type: 'application/gzip' })
      : null;
    const computedAdcFile = imagingResult.computedAdcGz
      ? new File([imagingResult.computedAdcGz], `${stem}_${spec.id}_computed_ADC.nii.gz`, { type: 'application/gzip' })
      : null;
    const computedFaFile = imagingResult.computedFaGz
      ? new File([imagingResult.computedFaGz], `${stem}_${spec.id}_computed_FA.nii.gz`, { type: 'application/gzip' })
      : null;
    const statsCsvFile = new File([buildVialStatsCsv(imagingResult.seriesStats)], `${stem}_${spec.id}_vial_stats.csv`, {
      type: 'text/csv',
    });
    const tempCsvFile = analytics.temperature?.estimates?.length
      ? new File([buildTemperatureCsv(analytics.temperature.estimates)], `${stem}_${spec.id}_adc_temperature.csv`, { type: 'text/csv' })
      : null;
    const snrCnrCsvFile =
      imagingResult.snrCnr || imagingResult.diffSnr
        ? new File(
            [buildSnrCnrCsv(imagingResult.snrCnr, imagingResult.diffSnr, imagingResult.rawSnrCnr, imagingResult.rawDiffSnr)],
            `${stem}_${spec.id}_snr_cnr.csv`,
            { type: 'text/csv' },
          )
        : null;

    const output = {
      phantom: spec.id,
      stem,
      refFile: refEntrySnapshot.file,
      registrationMode,
      registrationPreset,
      petMaskThreshold,
      rayleighCorrection,
      scanDate: validatedDate,
      planSnapshot,
      seriesStats: imagingResult.seriesStats,
      dwiSummary: imagingResult.dwiSummary || null,
      dwiPreprocessing: imagingResult.dwiPreprocessing || null,
      snrCnr: imagingResult.snrCnr || null,
      rawSnrCnr: imagingResult.rawSnrCnr || null,
      diffSnr: imagingResult.diffSnr || null,
      rawDiffSnr: imagingResult.rawDiffSnr || null,
      vendorComparisons: [],
      hiddenVendorSeries: new Set(),
      analytics,
      referenceTemperatureC,
      selectedSeriesIdx: 0,
      selectedSnrContrastIdx: null,
      measure: 'mean',
      errMode: 'sd',
      cnrVial1: null,
      cnrVial2: null,
      diffPairKey: null,
      templateSimilarity: imagingResult.templateSimilarity || null,
      warnings: runWarnings,
      normalizedSession: null,
      artifacts: {
        vial_overlay: vialOverlayFile,
        vial_overlay_dwi: vialOverlayDwiFile,
        warped_reference: warpedRefFile,
        template_scanner_space: templateScannerFile,
        t1_in_dwi: t1InDwiFile,
        dwi_preproc: dwiPreprocFile,
        n4_bias_field: n4BiasFile,
        computed_adc: computedAdcFile,
        computed_fa: computedFaFile,
        vial_stats: statsCsvFile,
        t1_fits: null,
        t2_fits: null,
        temperature: tempCsvFile,
        snr_cnr: snrCnrCsvFile,
        vendor_compare: null,
        qa_report: null,
        qa_report_html: null,
      },
    };
    lastOutput = output;
    refreshReportDerivedArtifacts(output);
    if (multiSessionState.selectedSessionIds instanceof Set && output.normalizedSession) {
      multiSessionState.selectedSessionIds.add(output.normalizedSession.id);
    }

    $('outputSection').open = true;
    renderReportView();

    overlayVisible = true;
    await displayVolumesInViewer(refEntrySnapshot.file, vialOverlayFile, spec.id, 'overlay');
    if (runToken !== activeRunToken) return null;

    const sim = imagingResult.templateSimilarity;
    if (sim?.lowFit) {
      const msg = `${spec.id} QA complete — warning: low template match (Dice ${sim.foregroundDice.toFixed(2)}, r ${sim.pearsonR.toFixed(2)}); inspect vial overlay`;
      progress.end(msg);
      setStatus(msg);
    } else {
      progress.end(`${spec.id} QA complete`);
      setStatus(`${spec.id} QA complete — inspect vial overlay or open Report tab`);
    }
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
    if (activeQaRunToken === runToken) {
      activeQaRunToken = null;
    }
    progress.stopTimer();
    restoreIdleControls();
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
renderReportView();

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
        if (isQaRunning()) {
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
        if (parameters.rayleighCorrection != null) $('rayleighCorrection').checked = Boolean(parameters.rayleighCorrection);
        const wantedSteps = new Set();
        if (parameters.dwiSteps != null) {
          if (!Array.isArray(parameters.dwiSteps)) {
            throw new Error('Invalid dwiSteps; expected an array of step names.');
          }
          const validSteps = new Set(['gradcheck', 'dwidenoise', 'mrgibbs', 'dwibiascorrect']);
          for (const step of parameters.dwiSteps) {
            if (!validSteps.has(step)) {
              throw new Error(`Invalid dwiSteps entry "${step}"; expected one of gradcheck, dwidenoise, mrgibbs, dwibiascorrect.`);
            }
            wantedSteps.add(step);
          }
        }
        $('dwiStepGradcheck').checked = wantedSteps.has('gradcheck');
        $('dwiStepDenoise').checked = wantedSteps.has('dwidenoise');
        $('dwiStepDegibbs').checked = wantedSteps.has('mrgibbs');
        $('dwiStepN4').checked = wantedSteps.has('dwibiascorrect');
        $('dwiCoregT1').checked = Boolean(parameters.coregisterT1ToDwi);

        const pairedSidecars = inputDetails?.images?.sidecars || [];
        const allFiles = [...inputs.images, ...pairedSidecars];
        await loadSessionFiles(Promise.resolve(allFiles), {
          signal,
          phantomOverride: parameters.phantom || null,
        });
        // Apply explicit WebMCP scanDate and validated dwiShell AFTER loadSessionFiles so they always win.
        if (parameters.scanDate != null) {
          const parsedDate = parseStrictCalendarDate(parameters.scanDate);
          if (!parsedDate) {
            throw new Error(`Invalid scanDate "${parameters.scanDate}"; expected YYYY-MM-DD.`);
          }
          $('scanDateInput').value = parsedDate.dateStr;
        }
        if (parameters.dwiShell != null) {
          const requested = String(parameters.dwiShell);
          const validOptions = Array.from($('dwiShellSelect').options).map((o) => o.value);
          if (!validOptions.includes(requested)) {
            throw new Error(`Invalid dwiShell "${requested}"; available: ${validOptions.join(', ')}.`);
          }
          $('dwiShellSelect').value = requested;
        }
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
