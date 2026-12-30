// DentalSegmentator: browser-local 3D nnU-Net v2 multi-class dental CBCT segmentation.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  ProgressManager,
} from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { imageFiles, registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { readImageFiles, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import {
  assertNiftiFileSize,
  assertTotalInputSize,
  computeSliceTransform,
  decodeNiftiVolume,
  encodeNiftiGz,
  encodeRgbaToPng,
  extractAnatomicalSlice,
  maskToBinaryStl,
  resolveAnatomicalAxes,
  selectSingleConvertedVolume,
  sha256Hex,
  sliceToRgba,
} from '@neurodesk/dental-core';
import { APP, DEFAULTS, DENTAL_CLASSES, validateDentalSegOptions } from './config.js';
import {
  buildBinaryMaskForStlClass,
  buildDentalSegCsv,
  buildDentalSegReportJson,
} from './core/dentalSegmentator.js';
import { renderDentalSegReport } from './display.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'nnU-Net 3D CBCT · Jaws · Teeth · Mandibular Canal',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

let viewMode = 'mpr';
const toolbar = createViewerToolbar({
  views: [
    {
      id: 'mpr',
      label: '3-Plane MPR',
      active: true,
      onClick: () => {
        viewMode = 'mpr';
        toolbar.setActive('mpr');
        updateViewMode();
      },
    },
    {
      id: 'report',
      label: 'Volumes',
      disabled: true,
      onClick: () => {
        if (!lastRun) {
          toolbar.setActive(viewMode);
          return;
        }
        viewMode = 'report';
        toolbar.setActive('report');
        updateViewMode();
      },
    },
  ],
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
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
  onView: (stage) => {
    viewMode = (stage === 'mask' || stage === 'snapshot' || stage === 'surface') ? 'mpr' : 'report';
    toolbar.setActive(viewMode);
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let volState = null; // { vol, meta }
let lastRun = null; // { result, runMeta, labelVol }
let persistentWorker = null;
let isRunning = false;
let activeRunCancel = null;
let runSeq = 0;
let loadSeq = 0;

function status(message, error = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function syncViewTabs() {
  const reportTab = toolbar.viewTabs?.querySelector('[data-view="report"]');
  if (reportTab) reportTab.disabled = !lastRun;
}

function updateRunButton() {
  $('runBtn').disabled = !volState || isRunning;
}

function abortActiveRun() {
  activeRunCancel?.();
}

function resetWorker() {
  if (persistentWorker) {
    persistentWorker.terminate();
    persistentWorker = null;
  }
}

function compositeLabelOverlay(rgba, labelSliceData) {
  if (!labelSliceData) return rgba;
  const out = new Uint8ClampedArray(rgba);
  for (let i = 0; i < labelSliceData.length; i++) {
    const cls = labelSliceData[i];
    if (cls < 1 || cls > DENTAL_CLASSES.length) continue;
    const [cr, cg, cb, ca] = DENTAL_CLASSES[cls - 1].rgba;
    const alpha = ca / 255;
    const inv = 1 - alpha;
    const p = i * 4;
    out[p] = Math.round(out[p] * inv + cr * alpha);
    out[p + 1] = Math.round(out[p + 1] * inv + cg * alpha);
    out[p + 2] = Math.round(out[p + 2] * inv + cb * alpha);
  }
  return out;
}

function renderMprCanvas() {
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(540, Math.round(rect.width || canvas.width || 840));
  const h = Math.max(300, Math.round(rect.height || canvas.height || 520));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  const cs = getComputedStyle(document.documentElement);
  const bg = cs.getPropertyValue('--nd-color-viewer-bg').trim() || '#11161d';
  const fg = cs.getPropertyValue('--nd-color-text').trim() || '#e5e7eb';
  const muted = cs.getPropertyValue('--nd-color-text-muted').trim() || '#94a3b8';
  const border = cs.getPropertyValue('--nd-color-border').trim() || '#334155';

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  if (!volState) {
    ctx.fillStyle = fg;
    ctx.font = '14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Load a 3D dental CT/CBCT volume or select the clinical example.', w / 2, h / 2);
    return;
  }

  const legendH = 28;
  const panelH = h - legendH;
  const panelW = Math.floor(w / 3);
  const planes = [
    { key: 'axial', label: 'Axial', idx: Number($('axialSlider').value) || 0 },
    { key: 'coronal', label: 'Coronal', idx: Number($('coronalSlider').value) || 0 },
    { key: 'sagittal', label: 'Sagittal', idx: Number($('sagittalSlider').value) || 0 },
  ];

  planes.forEach((p, slot) => {
    const x0 = slot * panelW;
    const slice = extractAnatomicalSlice(volState.vol, p.key, p.idx);
    let rgba = sliceToRgba(slice.data, slice.width, slice.height, { windowWidth: 2800, windowCenter: 600 });
    if (lastRun?.labelVol) {
      const lSlice = extractAnatomicalSlice(lastRun.labelVol, p.key, p.idx);
      rgba = compositeLabelOverlay(rgba, lSlice.data);
    }

    const off = document.createElement('canvas');
    off.width = slice.width;
    off.height = slice.height;
    off.getContext('2d').putImageData(new ImageData(rgba, slice.width, slice.height), 0, 0);

    const tr = computeSliceTransform(panelW, panelH, slice.width, slice.height, {
      spacingX: slice.spacingX,
      spacingY: slice.spacingY,
      pad: 22,
    });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, x0 + tr.ox, tr.oy, tr.drawW, tr.drawH);

    ctx.strokeStyle = border;
    ctx.strokeRect(x0 + 0.5, 0.5, panelW - 1, panelH - 1);
    ctx.fillStyle = fg;
    ctx.font = '12px Inter, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(`${p.label} ${slice.index + 1}/${slice.depth}`, x0 + 10, 16);

    ctx.fillStyle = muted;
    ctx.font = '600 11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(slice.labels.top, x0 + panelW * 0.5, 28);
    ctx.fillText(slice.labels.bottom, x0 + panelW * 0.5, panelH - 10);
    ctx.fillText(slice.labels.left, x0 + 11, panelH * 0.5);
    ctx.fillText(slice.labels.right, x0 + panelW - 11, panelH * 0.5);
  });

  // Draw 5-class color legend along bottom strip
  ctx.font = '11px Inter, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  let lx = 12;
  const ly = panelH + legendH * 0.5;
  for (const cls of DENTAL_CLASSES) {
    ctx.fillStyle = cls.hex;
    ctx.fillRect(lx, ly - 5, 10, 10);
    ctx.fillStyle = fg;
    ctx.fillText(cls.name, lx + 14, ly);
    lx += ctx.measureText(cls.name).width + 28;
  }
}

function updateViewMode() {
  $('canvas').hidden = viewMode !== 'mpr';
  $('reportView').hidden = viewMode !== 'report';
  if (viewMode === 'mpr') renderMprCanvas();
  if (viewMode === 'report' && lastRun) renderDentalSegReport($('reportView'), lastRun.result, lastRun.runMeta);
}

async function loadCbctFiles(files, signal = null) {
  const list = Array.from(files || []);
  if (!list.length) return false;
  const myLoadSeq = ++loadSeq;
  const isNifti = list.length === 1 && /\.nii(\.gz)?$/i.test(list[0].name);
  let bytes;
  let name;
  let seriesWarning = null;
  if (isNifti) {
    assertNiftiFileSize(list[0]);
    bytes = new Uint8Array(await list[0].arrayBuffer());
    name = list[0].name;
  } else {
    status('Converting DICOM series via dcm2niix...');
    const out = await readImageFiles(list, { signal });
    if (myLoadSeq !== loadSeq || signal?.aborted) return false;
    const selected = await selectSingleConvertedVolume(out);
    const nii = selected.file;
    seriesWarning = selected.warning;
    assertNiftiFileSize(nii);
    bytes = new Uint8Array(await nii.arrayBuffer());
    name = nii.name;
  }
  if (myLoadSeq !== loadSeq || signal?.aborted) return false;

  const sha256 = await sha256Hex(bytes);
  if (myLoadSeq !== loadSeq || signal?.aborted) return false;
  const vol = await decodeNiftiVolume(bytes, { signal });
  if (myLoadSeq !== loadSeq || signal?.aborted) return false;
  if (seriesWarning) {
    vol.warnings = [seriesWarning, ...(vol.warnings || [])];
  }

  runSeq += 1;
  abortActiveRun();
  volState = { vol, meta: { name, sha256, size: bytes.byteLength, dims: vol.dims } };
  lastRun = null;
  results.render({});
  $('reportView').replaceChildren();
  syncViewTabs();
  if (viewMode === 'report') {
    viewMode = 'mpr';
    toolbar.setActive('mpr');
    updateViewMode();
  }
  $('emptyState').hidden = true;

  const anat = resolveAnatomicalAxes(vol.affine);
  const setSlider = (id, dim) => {
    const el = $(id);
    el.max = String(Math.max(0, dim - 1));
    el.value = String(Math.floor(dim / 2));
  };
  setSlider('sagittalSlider', vol.dims[anat.r.axis]);
  setSlider('coronalSlider', vol.dims[anat.a.axis]);
  setSlider('axialSlider', vol.dims[anat.s.axis]);

  $('fileInfo').textContent = `${name} (${vol.dims.join('×')} vox)`;
  updateRunButton();
  renderMprCanvas();
  for (const w of vol.warnings || []) {
    log.log(w, 'warn');
  }
  const warnSuffix = vol.warnings?.length ? ` · ${vol.warnings[0]}` : '';
  status(`Loaded CBCT volume "${name}" (${vol.dims.join('×')} vox).${warnSuffix}`);
  return true;
}

function readOptionsFromUi() {
  return validateDentalSegOptions({
    stepSize: Number($('stepSize').value),
    exportStlClass: $('exportStlClass').value,
    backend: $('backend').value,
  });
}

function runWorkerSegmentation(vol, options, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Operation cancelled');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    if (!persistentWorker) {
      persistentWorker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    }
    const worker = persistentWorker;

    const detach = () => {
      signal?.removeEventListener('abort', onCancel);
      worker.onmessage = null;
      worker.onerror = null;
    };

    const onCancel = () => {
      detach();
      resetWorker();
      const err = new Error('Operation cancelled');
      err.name = 'AbortError';
      reject(err);
    };
    signal?.addEventListener('abort', onCancel, { once: true });

    worker.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === 'progress') {
        const frac = Number.isFinite(msg.pct) ? Math.max(0, Math.min(1, msg.pct / 100)) : 0;
        progress.setProgress(frac, msg.message);
      } else if (msg.type === 'log') {
        log.log(msg.message);
      } else if (msg.type === 'done') {
        detach();
        resolve(msg);
      } else if (msg.type === 'error') {
        detach();
        resetWorker();
        reject(new Error(msg.message || 'DentalSegmentator inference failed'));
      }
    };
    worker.onerror = (err) => {
      detach();
      resetWorker();
      reject(new Error(err.message || 'Worker error during DentalSegmentator inference'));
    };

    worker.postMessage({ vol, options });
  });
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
    progress.begin('Starting DentalSegmentator 3D inference...');
    const out = await runWorkerSegmentation(snapVol, opts, runSignal);
    if (isStale()) {
      progress.reset(runSignal.aborted ? 'Segmentation cancelled' : 'Segmentation superseded');
      return null;
    }

    const result = out.result;
    const labelVol = {
      ...snapVol,
      data: result.labels,
    };
    const runMeta = { backend: out.backend, inferenceMs: out.inferenceMs };

    progress.setProgress(0.95, 'Encoding NIfTI mask and 3D STL surface...');
    const maskNiiGz = await encodeNiftiGz({
      dims: snapVol.dims,
      affine: snapVol.affine,
      data: result.labels,
      datatype: 'UINT8',
      descrip: 'DentalSegmentator 5-class mask',
    });
    if (isStale()) {
      progress.reset(runSignal.aborted ? 'Segmentation cancelled' : 'Segmentation superseded');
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
        log.log(`Skipped STL surface export: ${stlErr instanceof Error ? stlErr.message : String(stlErr)}`, 'warn');
      }
    }
    if (isStale()) {
      progress.reset(runSignal.aborted ? 'Segmentation cancelled' : 'Segmentation superseded');
      return null;
    }

    // Commit UI state only after all async steps succeed and generation/abort checks pass
    lastRun = { result, runMeta, labelVol };
    syncViewTabs();
    renderMprCanvas();
    const ctx = $('canvas').getContext('2d');
    const imgData = ctx.getImageData(0, 0, $('canvas').width, $('canvas').height);
    const pngBytes = encodeRgbaToPng(imgData.data, $('canvas').width, $('canvas').height);

    const stem = snapMeta.name.replace(/\.nii(\.gz)?$/i, '').replace(/\.[^.]+$/, '');
    const jsonText = buildDentalSegReportJson(result, { cbct: snapMeta });
    const csvText = buildDentalSegCsv(result);

    const files = {
      mask: {
        description: '5-Class Dental Segmentation Mask (NIfTI .nii.gz)',
        file: new File([maskNiiGz], `${stem}_dental-segmentator-mask.nii.gz`, { type: 'application/gzip' }),
      },
      snapshot: {
        description: '3-Plane MPR Overlay Snapshot (PNG)',
        file: new File([pngBytes], `${stem}_dental-segmentator-mpr.png`, { type: 'image/png' }),
      },
      provenance: {
        description: 'DentalSegmentator Volumetric Report (JSON)',
        file: new File([jsonText], `${stem}_dental-segmentator-report.json`, { type: 'application/json' }),
      },
      metrics: {
        description: 'Per-Structure Volumes & Centroids (CSV)',
        file: new File([csvText], `${stem}_dental-segmentator-metrics.csv`, { type: 'text/csv' }),
      },
    };
    if (stlExport) {
      files.surface = {
        description: `3D Surface Mesh — ${opts.exportStlClass} (${stlExport.triangleCount.toLocaleString()} tris, Binary STL)`,
        file: new File([stlExport.stlBytes], `${stem}_${opts.exportStlClass}.stl`, { type: 'model/stl' }),
      };
    }

    results.render(files);
    $('outputSection').open = true;
    if (viewMode === 'report') renderDentalSegReport($('reportView'), result, runMeta);
    const msg = `Segmentation complete · ${result.detectedClasses}/5 structures detected (${(out.inferenceMs / 1000).toFixed(1)}s, ${out.backend})`;
    progress.end(msg);
    status(msg);
    return {
      result,
      artifacts: Object.entries(files).map(([role, { file }]) => ({ role, file })),
      provenance: JSON.parse(jsonText),
    };
  } catch (err) {
    if (err?.name === 'AbortError' || runSignal.aborted) {
      progress.reset('Segmentation cancelled');
      status('Segmentation cancelled');
      return null;
    }
    progress.reset('Segmentation failed');
    status(err instanceof Error ? err.message : String(err), true);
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

$('cbctInput').addEventListener('change', async (e) => {
  try {
    await loadCbctFiles(e.target.files);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

for (const id of ['axialSlider', 'coronalSlider', 'sagittalSlider']) {
  $(id).addEventListener('input', () => renderMprCanvas());
}

$('runBtn').addEventListener('click', () => {
  runSegmentation().catch(() => {});
});

bindFileDrop($('cbctField'), (files) => loadCbctFiles(files).catch((err) => status(err.message, true)));

const exampleSelector = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      if (!files.length) throw new Error('Example bundle missing CBCT volume.');
      const loaded = await loadCbctFiles(files, signal);
      assertCurrent();
      if (!loaded) {
        progress.reset();
        return;
      }
      progress.reset(`Loaded ${example.label}`);
      status(`Loaded ${example.label}`);
    } catch (err) {
      progress.reset();
      if (signal?.aborted || err?.name === 'AbortError') {
        status('Example download cancelled');
        return;
      }
      throw err;
    }
  },
});
$('exampleSlot').append(exampleSelector);

$('cancelButton').onclick = () => {
  exampleSelector.cancel();
  abortActiveRun();
};

updateRunButton();
syncViewTabs();
renderMprCanvas();

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    segment: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      const loaded = await loadCbctFiles(imageFiles(inputs, inputDetails, { image: 'cbct' }), signal);
      if (!loaded || signal?.aborted) return { artifacts: [], provenance: { cancelled: true } };
      const opts = validateDentalSegOptions({
        stepSize: parameters.stepSize ?? DEFAULTS.stepSize,
        exportStlClass: parameters.exportStlClass ?? DEFAULTS.exportStlClass,
        backend: parameters.backend ?? DEFAULTS.backend,
      });
      $('stepSize').value = String(opts.stepSize);
      $('exportStlClass').value = opts.exportStlClass;
      $('backend').value = opts.backend;
      const out = await runSegmentation(opts, signal);
      if (!out) return { artifacts: [], provenance: { cancelled: true } };
      return { artifacts: out.artifacts, provenance: out.provenance };
    },
  },
});

window.addEventListener('pagehide', () => {
  exampleSelector.destroy?.();
  abortActiveRun();
  resetWorker();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
