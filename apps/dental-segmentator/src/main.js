// DentalSegmentator: browser-local 3D nnU-Net v2 multi-class dental CBCT segmentation.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog } from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { imageFiles } from '@neurodesk/webapp-components/automation';
import { readImageFiles, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import {
  assertTotalInputSize,
  buildDentalOutputs,
  canvasToPngBytes,
  createMprCanvasViewer,
  encodeNiftiGz,
  maskToBinaryStl,
  resolveAnatomicalAxes,
} from '@neurodesk/dental-core';
import {
  createPersistentWorker,
  loadCbctVolume,
  mountDentalWorkspace,
} from '@neurodesk/dental-core/workspace';
import { APP, DEFAULTS, DENTAL_CLASSES, validateDentalSegOptions } from './config.js';
import {
  buildBinaryMaskForStlClass,
  buildDentalSegCsv,
  buildDentalSegReportJson,
} from './core/dentalSegmentator.js';
import { renderDentalSegReport } from './display.js';
import workerUrl from './worker.js?worker&url';
import examples from '../examples.json';

let volState = null; // { vol, meta }
let isRunning = false;
let activeRunCancel = null;
let runSeq = 0;
let loadSeq = 0;

const FORM_FIELDS = [
  { key: 'stepSize', type: 'number' },
  { key: 'exportStlClass', type: 'string' },
  { key: 'backend', type: 'string' },
];

const segWorker = createPersistentWorker(workerUrl, {
  errorLabel: 'Worker error during DentalSegmentator inference',
});

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: '#controls',
    viewer: '#viewer',
    status: '#status',
    title: APP.title,
    subtitle: 'nnU-Net 3D CBCT · Jaws · Teeth · Mandibular Canal',
    controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: 'mpr', label: '3-Plane MPR', active: true },
      { id: 'report', label: 'Volumes', disabled: true },
    ],
    contrast: false,
    window: false,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: false,
  }),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  defaultView: 'mpr',
  reportId: 'reportView',
  exampleControlId: 'exampleSlot',
  resultViewForStage: (stage) => (stage === 'mask' || stage === 'snapshot' || stage === 'surface' ? 'mpr' : 'report'),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      if (!files.length) throw new Error('Example bundle missing CBCT volume.');
      const loaded = await loadCbctFiles(files, signal);
      assertCurrent();
      if (!loaded) {
        ws.progress.reset();
        return;
      }
      ws.progress.reset(`Loaded ${example.label}`);
      ws.status(`Loaded ${example.label}`);
    } catch (err) {
      ws.progress.reset();
      if (signal?.aborted || err?.name === 'AbortError') {
        ws.status('Example download cancelled');
        return;
      }
      throw err;
    }
  },
  onViewChange: (_viewId, { showReport }) => {
    if (showReport) {
      const run = ws.getRun();
      if (run) renderDentalSegReport($('reportView'), run.result, run.runMeta);
    } else {
      mprViewer.render();
    }
  },
  onCancel: () => abortActiveRun(),
});

const { $ } = ws;

function syncViewTabs() {
  ws.syncTabDisabled('report', !ws.getRun());
}

function updateRunButton() {
  $('runBtn').disabled = !volState || isRunning;
}

function abortActiveRun() {
  activeRunCancel?.();
}

const mprViewer = createMprCanvasViewer($('canvas'), {
  anatomical: true,
  windowWidth: 2800,
  windowCenter: 600,
  showCrosshairs: false,
  showOrientationLabels: true,
  imageSmoothing: false,
  syncSlicesOnPick: false,
  minWidth: 540,
  minHeight: 300,
  labelPalette: DENTAL_CLASSES,
  getLabelVolume: () => ws.getRun()?.labelVol ?? null,
  getPanelTitle: (plane, slice) => `${plane[0].toUpperCase() + plane.slice(1)} ${slice.index + 1}/${slice.depth}`,
  getPanels: ({ volume, w, h }) => {
    if (!volume) return [];
    const legendH = 28;
    const panelH = Math.max(80, h - legendH);
    const panelW = Math.floor(w / 3);
    return [
      { id: 'axial', plane: 'axial', sliceIndex: Number($('axialSlider').value) || 0, rect: { x: 0, y: 0, w: panelW, h: panelH }, pad: 22 },
      { id: 'coronal', plane: 'coronal', sliceIndex: Number($('coronalSlider').value) || 0, rect: { x: panelW, y: 0, w: panelW, h: panelH }, pad: 22 },
      { id: 'sagittal', plane: 'sagittal', sliceIndex: Number($('sagittalSlider').value) || 0, rect: { x: panelW * 2, y: 0, w: w - panelW * 2, h: panelH }, pad: 22 },
    ];
  },
  renderEmpty: (ctx, { w, h, palette }) => {
    ctx.fillStyle = palette.fg;
    ctx.font = '14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Load a 3D dental CT/CBCT volume or select the clinical example.', w / 2, h / 2);
  },
  renderFooter: (ctx, { volume, h, palette }) => {
    if (!volume) return;
    const legendH = 28;
    const panelH = Math.max(80, h - legendH);
    ctx.font = '11px Inter, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    let lx = 12;
    const ly = panelH + legendH * 0.5;
    for (const cls of DENTAL_CLASSES) {
      ctx.fillStyle = cls.hex;
      ctx.fillRect(lx, ly - 5, 10, 10);
      ctx.fillStyle = palette.fg;
      ctx.fillText(cls.name, lx + 14, ly);
      lx += ctx.measureText(cls.name).width + 28;
    }
  },
  onSliceChange: (slices) => {
    for (const plane of ['axial', 'coronal', 'sagittal']) {
      const el = $(`${plane}Slider`);
      const max = Number(el.max) || 0;
      el.value = String(Math.max(0, Math.min(max, slices[plane])));
    }
  },
});

ws.onDestroy(() => {
  abortActiveRun();
  segWorker.destroy();
  mprViewer.destroy();
});

async function loadCbctFiles(files, signal = null) {
  const list = Array.from(files || []);
  if (!list.length) return false;
  const myLoadSeq = ++loadSeq;
  const loaded = await loadCbctVolume(list, {
    readImageFiles,
    signal,
    onStatus: (m) => ws.status(m),
  });
  if (myLoadSeq !== loadSeq || signal?.aborted) return false;

  const { vol, meta } = loaded;
  runSeq += 1;
  abortActiveRun();
  volState = { vol, meta: { name: meta.name, sha256: meta.sha256, size: meta.size, dims: vol.dims } };
  ws.syncCommittedFiles('cbctInput', list);
  ws.clearRun({ resetView: false });
  syncViewTabs();
  ws.setEmptyStateHidden(true);

  const anat = resolveAnatomicalAxes(vol.affine);
  const setSlider = (id, dim) => {
    const el = $(id);
    el.max = String(Math.max(0, dim - 1));
    const mid = Math.floor(dim / 2);
    el.value = String(mid);
    return mid;
  };
  const midSag = setSlider('sagittalSlider', vol.dims[anat.r.axis]);
  const midCor = setSlider('coronalSlider', vol.dims[anat.a.axis]);
  const midAx = setSlider('axialSlider', vol.dims[anat.s.axis]);

  $('fileInfo').textContent = `${meta.name} (${vol.dims.join('×')} vox)`;
  updateRunButton();
  mprViewer.setVolume(vol, { notify: false, slices: { axial: midAx, coronal: midCor, sagittal: midSag } });
  for (const w of vol.warnings || []) {
    ws.logLine(w, 'warn');
  }
  const warnSuffix = vol.warnings?.length ? ` · ${vol.warnings[0]}` : '';
  ws.status(`Loaded CBCT volume "${meta.name}" (${vol.dims.join('×')} vox).${warnSuffix}`);
  return true;
}

function readOptionsFromUi() {
  return validateDentalSegOptions(ws.readFormValues(FORM_FIELDS));
}

async function runSegmentation(overrideOptions = null, externalSignal = null) {
  if (!volState) throw new Error('Load a 3D dental CT or CBCT volume first.');
  const opts = overrideOptions ? validateDentalSegOptions(overrideOptions) : readOptionsFromUi();
  const snapSeq = ++runSeq;
  abortActiveRun();

  const runController = new AbortController();
  const runSignal = runController.signal;
  const onExternalAbort = () => runController.abort();
  if (externalSignal?.aborted) {
    runController.abort();
  } else {
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  }
  const cancelThisRun = () => runController.abort();
  activeRunCancel = cancelThisRun;
  isRunning = true;
  updateRunButton();

  const snapVol = volState.vol;
  const snapMeta = { ...volState.meta };
  const isStale = () => snapSeq !== runSeq || runSignal.aborted;

  try {
    ws.progress.begin('Starting DentalSegmentator 3D inference...');
    const out = await segWorker.run(
      { vol: snapVol, options: opts },
      {
        signal: runSignal,
        onProgress: (pct, message) => {
          const frac = Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : 0;
          ws.progress.setProgress(frac, message);
        },
        onLog: (message) => ws.logLine(message),
      },
    );
    if (isStale()) {
      ws.progress.reset(runSignal.aborted ? 'Segmentation cancelled' : 'Segmentation superseded');
      return null;
    }

    const result = out.result;
    const labelVol = { ...snapVol, data: result.labels };
    const runMeta = { backend: out.backend, inferenceMs: out.inferenceMs };

    ws.progress.setProgress(0.95, 'Encoding NIfTI mask and 3D STL surface...');
    const maskNiiGz = await encodeNiftiGz({
      dims: snapVol.dims,
      affine: snapVol.affine,
      data: result.labels,
      datatype: 'UINT8',
      descrip: 'DentalSegmentator 5-class mask',
    });
    if (isStale()) {
      ws.progress.reset(runSignal.aborted ? 'Segmentation cancelled' : 'Segmentation superseded');
      return null;
    }

    const stlMask = buildBinaryMaskForStlClass(result.labels, opts.exportStlClass);
    let stlExport = null;
    if (stlMask) {
      try {
        const { stlBytes, triangleCount } = maskToBinaryStl(stlMask, snapVol, {
          headerText: `DentalSegmentator ${opts.exportStlClass} (RAS mm)`,
          signal: runSignal,
        });
        if (stlBytes instanceof Uint8Array && triangleCount > 0) {
          stlExport = { stlBytes, triangleCount };
        }
      } catch (stlErr) {
        if (stlErr?.name === 'AbortError' || runSignal.aborted) throw stlErr;
        ws.logLine(`Skipped STL surface export: ${stlErr instanceof Error ? stlErr.message : String(stlErr)}`, 'warn');
      }
    }
    if (isStale()) {
      ws.progress.reset(runSignal.aborted ? 'Segmentation cancelled' : 'Segmentation superseded');
      return null;
    }

    ws.setRun({ result, runMeta, labelVol });
    syncViewTabs();
    mprViewer.render();
    const pngBytes = canvasToPngBytes($('canvas'));

    const stem = snapMeta.name.replace(/\.nii(\.gz)?$/i, '').replace(/\.[^.]+$/, '');
    const jsonText = buildDentalSegReportJson(result, { cbct: snapMeta });
    const csvText = buildDentalSegCsv(result);

    const entries = [
      { role: 'mask', description: '5-Class Dental Segmentation Mask (NIfTI .nii.gz)', filename: `${stem}_dental-segmentator-mask.nii.gz`, kind: 'nifti', content: maskNiiGz },
      { role: 'snapshot', description: '3-Plane MPR Overlay Snapshot (PNG)', filename: `${stem}_dental-segmentator-mpr.png`, kind: 'png', content: pngBytes },
      { role: 'provenance', description: 'DentalSegmentator Volumetric Report (JSON)', filename: `${stem}_dental-segmentator-report.json`, kind: 'json', content: jsonText },
      { role: 'metrics', description: 'Per-Structure Volumes & Centroids (CSV)', filename: `${stem}_dental-segmentator-metrics.csv`, kind: 'csv', content: csvText },
    ];
    if (stlExport) {
      entries.push({
        role: 'surface',
        description: `3D Surface Mesh — ${opts.exportStlClass} (${stlExport.triangleCount.toLocaleString()} tris, Binary STL)`,
        filename: `${stem}_${opts.exportStlClass}.stl`,
        kind: 'stl',
        content: stlExport.stlBytes,
      });
    }
    const { files } = buildDentalOutputs(entries);

    const msg = `Segmentation complete · ${result.detectedClasses}/5 structures detected (${(out.inferenceMs / 1000).toFixed(1)}s, ${out.backend})`;
    const pub = ws.publishRun(
      { result, runMeta, labelVol },
      {
        files,
        provenance: JSON.parse(jsonText),
        renderReport: (el) => renderDentalSegReport(el, result, runMeta),
        statusMessage: msg,
      },
    );
    return { result, ...pub };
  } catch (err) {
    if (err?.name === 'AbortError' || runSignal.aborted) {
      ws.progress.reset('Segmentation cancelled');
      ws.status('Segmentation cancelled');
      return null;
    }
    segWorker.reset();
    ws.progress.reset('Segmentation failed');
    ws.status(err instanceof Error ? err.message : String(err), true);
    throw err;
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (activeRunCancel === cancelThisRun) {
      activeRunCancel = null;
      isRunning = false;
      updateRunButton();
    }
  }
}

ws.bindFileInput('cbctInput', (files) => loadCbctFiles(files), {
  dropZone: 'cbctField',
  cancelExample: false,
  onDropError: (err) => ws.status(err instanceof Error ? err.message : String(err), true),
});

for (const [plane, id] of [['axial', 'axialSlider'], ['coronal', 'coronalSlider'], ['sagittal', 'sagittalSlider']]) {
  $(id).addEventListener('input', () => mprViewer.setSlice(plane, Number($(id).value) || 0));
}

$('runBtn').addEventListener('click', () => {
  runSegmentation().catch(() => {});
});

updateRunButton();
syncViewTabs();
mprViewer.render();

ws.registerAutomation(
  {
    segment: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      const loaded = await loadCbctFiles(imageFiles(inputs, inputDetails, { image: 'cbct' }), signal);
      if (!loaded || signal?.aborted) return { artifacts: [], provenance: { cancelled: true } };
      const opts = validateDentalSegOptions({
        stepSize: parameters.stepSize ?? DEFAULTS.stepSize,
        exportStlClass: parameters.exportStlClass ?? DEFAULTS.exportStlClass,
        backend: parameters.backend ?? DEFAULTS.backend,
      });
      ws.applyFormValues(FORM_FIELDS, opts);
      const out = await runSegmentation(opts, signal);
      if (!out) return { artifacts: [], provenance: { cancelled: true } };
      return { artifacts: out.artifacts, provenance: out.provenance };
    },
  },
  {
    convertDicom: (files, opts) => {
      assertTotalInputSize(files);
      return runDcm2niix(files, opts);
    },
  },
);

export default ws.exports();
