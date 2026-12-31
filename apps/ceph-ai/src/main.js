// Ceph AI: automatic 29-landmark HRNet-W32 lateral cephalogram tracing & cephalometric analysis.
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
import {
  calibrationFromPixelsPerMm,
  decodeRadiographBytes,
  encodeRgbaToPng,
  isCalibrated,
  sha256Hex,
  uncalibrated,
} from '@neurodesk/dental-core';
import {
  APP,
  DEFAULTS,
  isVerifiedAarizExample,
  validateCephAiOptions,
  VERIFIED_AARIZ_EXAMPLE,
} from './config.js';
import {
  applyConfidenceThreshold,
  buildCephAiCsv,
  buildCephAiReportJson,
  CEPH_TRACING_LINES,
  computeCephalometricMeasurements,
  extractDicomPixelSpacingXY,
} from './core/cephAi.js';
import { renderCephAiReport } from './display.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: '29-Landmark HRNet-W32 · Steiner · Tweed · McNamara',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

let viewMode = 'tracing';
const toolbar = createViewerToolbar({
  views: [
    {
      id: 'tracing',
      label: 'Tracing',
      active: true,
      onClick: () => {
        viewMode = 'tracing';
        toolbar.setActive('tracing');
        updateViewMode();
      },
    },
    {
      id: 'report',
      label: 'Report',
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
    viewMode = stage === 'tracing' ? 'tracing' : 'report';
    toolbar.setActive(viewMode);
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let imgState = null; // { rgba, width, height, bitmapCanvas, meta, dicomCalibration, dicomSpacingXY }
let landmarks = null; // symbol -> { symbol, name, group, x, y, confidence, lowConfidence, refined }
let lastRun = null; // { result, runMeta, snapMeta, inferenceOptions }
let persistentWorker = null;
let isRunning = false;
let activeRunCancel = null;
let runSeq = 0;
let loadSeq = 0;
let drawTransform = null; // { ox, oy, scale }
let draggingSymbol = null;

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
  $('runBtn').disabled = !imgState || isRunning;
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

function currentCalibration(overrideSpacingMm = undefined) {
  if (imgState?.dicomSpacingXY?.anisotropic) {
    return {
      ...uncalibrated(imgState.dicomSpacingXY.note),
      pixelSpacingXY: imgState.dicomSpacingXY,
    };
  }
  const spacing = overrideSpacingMm !== undefined
    ? overrideSpacingMm
    : ($('pixelSpacingMm').value.trim() ? Number($('pixelSpacingMm').value) : null);
  if (Number.isFinite(spacing) && spacing > 0) {
    return calibrationFromPixelsPerMm(1 / spacing, { note: `Pixel spacing ${spacing} mm/px` });
  }
  if (imgState?.dicomCalibration && isCalibrated(imgState.dicomCalibration)) {
    return imgState.dicomCalibration;
  }
  return imgState?.dicomCalibration || uncalibrated();
}

function renderTracingCanvas() {
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(400, Math.round(rect.width || canvas.width || 760));
  const h = Math.max(280, Math.round(rect.height || canvas.height || 520));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  const cs = getComputedStyle(document.documentElement);
  const bg = cs.getPropertyValue('--nd-color-viewer-bg').trim() || '#11161d';
  const fg = cs.getPropertyValue('--nd-color-text').trim() || '#e5e7eb';
  const accent = cs.getPropertyValue('--nd-color-primary').trim() || '#16a34a';

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  if (!imgState) {
    drawTransform = null;
    ctx.fillStyle = fg;
    ctx.font = '14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Load a lateral cephalogram or select the Aariz clinical example.', w / 2, h / 2);
    return;
  }

  const pad = 16;
  const scale = Math.min((w - 2 * pad) / imgState.width, (h - 2 * pad) / imgState.height);
  const drawW = imgState.width * scale;
  const drawH = imgState.height * scale;
  const ox = (w - drawW) * 0.5;
  const oy = (h - drawH) * 0.5;
  drawTransform = { ox, oy, scale };

  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(imgState.bitmapCanvas, ox, oy, drawW, drawH);

  if (!landmarks) return;

  const toCanvas = (p) => [ox + p.x * scale, oy + p.y * scale];

  // Draw cephalometric reference planes
  ctx.save();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
  for (const [aSym, bSym] of CEPH_TRACING_LINES) {
    const a = landmarks[aSym];
    const b = landmarks[bSym];
    if (!a || !b) continue;
    const [x1, y1] = toCanvas(a);
    const [x2, y2] = toCanvas(b);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  // Draw 29 landmarks color-coded by confidence / group
  ctx.font = 'bold 11px Inter, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const lm of Object.values(landmarks)) {
    const [cx, cy] = toCanvas(lm);
    const isDrag = draggingSymbol === lm.symbol;
    const color = lm.refined
      ? '#38bdf8'
      : lm.lowConfidence
        ? '#f59e0b'
        : lm.group === 'soft-tissue'
          ? '#f472b6'
          : lm.group === 'dental'
            ? '#facc15'
            : accent;
    ctx.fillStyle = color;
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, isDrag ? 6 : 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    const textWidth = ctx.measureText(lm.symbol).width;
    const rightBound = Math.min(w - 6, ox + drawW - 4);
    const placeLeft = cx + 6 + textWidth > rightBound;
    const lx = placeLeft
      ? Math.max(4, cx - 6 - textWidth)
      : Math.max(4, cx + 6);
    const ly = Math.max(10, Math.min(h - 10, cy));
    ctx.fillStyle = '#0f172a';
    ctx.fillText(lm.symbol, lx + 1, ly + 1);
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(lm.symbol, lx, ly);
  }
  ctx.restore();
}

function updateViewMode() {
  $('canvas').hidden = viewMode !== 'tracing';
  $('reportView').hidden = viewMode !== 'report';
  if (viewMode === 'tracing') renderTracingCanvas();
  if (viewMode === 'report' && lastRun) renderCephAiReport($('reportView'), lastRun.result, lastRun.runMeta);
}

function buildResultFiles(result, snapMeta) {
  renderTracingCanvas();
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const pngBytes = encodeRgbaToPng(imgData.data, canvas.width, canvas.height);
  const jsonText = buildCephAiReportJson(result, { radiograph: snapMeta });
  const csvText = buildCephAiCsv(result);
  const stem = snapMeta.name.replace(/\.[^.]+$/, '');

  return {
    files: {
      tracing: {
        description: 'Annotated 29-Landmark Cephalometric Tracing (PNG)',
        file: new File([pngBytes], `${stem}_ceph-ai-tracing.png`, { type: 'image/png' }),
      },
      provenance: {
        description: 'Cephalometric Analysis & Landmarks Report (JSON)',
        file: new File([jsonText], `${stem}_ceph-ai-report.json`, { type: 'application/json' }),
      },
      metrics: {
        description: 'Cephalometric Measurements & Landmarks (CSV)',
        file: new File([csvText], `${stem}_ceph-ai-metrics.csv`, { type: 'text/csv' }),
      },
    },
    provenanceObj: JSON.parse(jsonText),
  };
}

function recomputeAndPublish(opts, runMeta, snapMeta, inferenceOptions) {
  const cal = currentCalibration(opts.pixelSpacingMm);
  const pixelSpacingXY = imgState?.dicomSpacingXY?.anisotropic ? imgState.dicomSpacingXY : null;
  landmarks = applyConfidenceThreshold(landmarks, opts.confidenceThreshold);
  const result = computeCephalometricMeasurements(landmarks, cal, {
    ...opts,
    pixelSpacingXY,
    autoFlipped: Boolean(runMeta?.autoFlipped),
  });
  lastRun = { result, runMeta, snapMeta, inferenceOptions };
  syncViewTabs();
  const { files, provenanceObj } = buildResultFiles(result, snapMeta);
  results.render(files);
  $('outputSection').open = true;
  if (viewMode === 'report') renderCephAiReport($('reportView'), result, runMeta);
  const s = result.summary;
  const msg = `Detected ${s.detectedLandmarks} landmarks · SNA ${s.snaDeg ?? '—'}° · SNB ${s.snbDeg ?? '—'}° · ANB ${s.anbDeg ?? '—'}° (${s.skeletalClass})`;
  return { result, files, provenanceObj, msg };
}

function readPostprocessOptionsWithInferenceSnapshot() {
  const snap = lastRun?.inferenceOptions || {
    flipHorizontal: DEFAULTS.flipHorizontal,
    backend: DEFAULTS.backend,
  };
  return validateCephAiOptions({
    pixelSpacingMm: $('pixelSpacingMm').value.trim() ? Number($('pixelSpacingMm').value) : null,
    confidenceThreshold: Number($('confidenceThreshold').value),
    flipHorizontal: snap.flipHorizontal,
    backend: snap.backend,
  });
}

// Interactive drag-to-refine for any detected landmark
function pointerToImage(e) {
  if (!drawTransform || !imgState) return null;
  const canvas = $('canvas');
  const rect = canvas.getBoundingClientRect();
  const cx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width;
  const cy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height;
  return {
    cx,
    cy,
    ix: Math.max(0, Math.min(imgState.width - 1, (cx - drawTransform.ox) / drawTransform.scale)),
    iy: Math.max(0, Math.min(imgState.height - 1, (cy - drawTransform.oy) / drawTransform.scale)),
  };
}

$('canvas').addEventListener('pointerdown', (e) => {
  if (!landmarks || !drawTransform || isRunning) return;
  const pt = pointerToImage(e);
  if (!pt) return;
  let nearest = null;
  let bestDist = 14;
  for (const lm of Object.values(landmarks)) {
    const lx = drawTransform.ox + lm.x * drawTransform.scale;
    const ly = drawTransform.oy + lm.y * drawTransform.scale;
    const d = Math.hypot(pt.cx - lx, pt.cy - ly);
    if (d < bestDist) {
      bestDist = d;
      nearest = lm.symbol;
    }
  }
  if (nearest) {
    draggingSymbol = nearest;
    $('canvas').setPointerCapture?.(e.pointerId);
    renderTracingCanvas();
  }
});

$('canvas').addEventListener('pointermove', (e) => {
  if (!draggingSymbol || !landmarks) return;
  const pt = pointerToImage(e);
  if (!pt) return;
  landmarks[draggingSymbol] = {
    ...landmarks[draggingSymbol],
    x: Math.round(pt.ix * 100) / 100,
    y: Math.round(pt.iy * 100) / 100,
    refined: true,
    lowConfidence: false,
  };
  renderTracingCanvas();
});

function finishDrag() {
  if (!draggingSymbol || !lastRun) {
    draggingSymbol = null;
    return;
  }
  const sym = draggingSymbol;
  draggingSymbol = null;
  try {
    const opts = readPostprocessOptionsWithInferenceSnapshot();
    const { msg } = recomputeAndPublish(opts, lastRun.runMeta, lastRun.snapMeta, lastRun.inferenceOptions);
    status(`Refined ${sym} · ${msg}`);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
}

$('canvas').addEventListener('pointerup', finishDrag);
$('canvas').addEventListener('pointercancel', finishDrag);

async function loadRadiographFiles(files, signal = null) {
  const list = Array.from(files || []);
  if (!list.length) return false;
  const myLoadSeq = ++loadSeq;
  const file = list[0];
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (myLoadSeq !== loadSeq || signal?.aborted) return false;
  const sha256 = await sha256Hex(bytes);
  if (myLoadSeq !== loadSeq || signal?.aborted) return false;
  const decoded = await decodeRadiographBytes(bytes, file.name);
  if (myLoadSeq !== loadSeq || signal?.aborted) return false;

  const off = document.createElement('canvas');
  off.width = decoded.width;
  off.height = decoded.height;
  off.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(decoded.rgba), decoded.width, decoded.height), 0, 0);

  const dicomSpacingXY = extractDicomPixelSpacingXY(decoded.meta);

  runSeq += 1;
  abortActiveRun();
  imgState = {
    rgba: decoded.rgba,
    width: decoded.width,
    height: decoded.height,
    bitmapCanvas: off,
    meta: { name: file.name, sha256, size: bytes.byteLength, width: decoded.width, height: decoded.height },
    dicomCalibration: decoded.calibration,
    dicomSpacingXY,
  };
  landmarks = null;
  lastRun = null;
  results.render({});
  $('reportView').replaceChildren();
  syncViewTabs();
  if (viewMode === 'report') {
    viewMode = 'tracing';
    toolbar.setActive('tracing');
    updateViewMode();
  }
  $('emptyState').hidden = true;

  if (isVerifiedAarizExample(imgState.meta)) {
    $('pixelSpacingMm').value = String(VERIFIED_AARIZ_EXAMPLE.pixelSpacingMm);
    log.log(`Verified Aariz clinical lateral cephalogram detected (${VERIFIED_AARIZ_EXAMPLE.pixelSpacingMm} mm/px; ${VERIFIED_AARIZ_EXAMPLE.citation}).`);
  } else if (dicomSpacingXY?.anisotropic) {
    $('pixelSpacingMm').value = '';
    log.log(`Loaded anisotropic DICOM spacing (${dicomSpacingXY.note}); physical row/column scaling will be applied to angular and linear metrics.`);
  } else if (decoded.calibration && isCalibrated(decoded.calibration)) {
    $('pixelSpacingMm').value = String(decoded.calibration.mmPerPixel);
    log.log(`Loaded DICOM pixel spacing calibration: ${decoded.calibration.mmPerPixel} mm/px.`);
  } else {
    $('pixelSpacingMm').value = '';
  }

  $('fileInfo').textContent = `${file.name} (${decoded.width}×${decoded.height} px)`;
  updateRunButton();
  renderTracingCanvas();
  status(`Loaded lateral cephalogram "${file.name}" (${decoded.width}×${decoded.height} px).`);
  return true;
}

function readOptionsFromUi() {
  return validateCephAiOptions({
    pixelSpacingMm: $('pixelSpacingMm').value.trim() ? Number($('pixelSpacingMm').value) : null,
    confidenceThreshold: Number($('confidenceThreshold').value),
    flipHorizontal: $('flipHorizontal').checked,
    backend: $('backend').value,
  });
}

function runWorkerDetection(rgba, width, height, options, signal = null) {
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
        reject(new Error(msg.message || 'CEPHA29 inference failed'));
      }
    };
    worker.onerror = (err) => {
      detach();
      resetWorker();
      reject(new Error(err.message || 'Worker error during CEPHA29 inference'));
    };

    worker.postMessage({ rgba, width, height, options });
  });
}

async function runDetection(overrideOptions = null, externalSignal = null) {
  if (!imgState) throw new Error('Load a lateral cephalogram first.');
  const opts = overrideOptions ? validateCephAiOptions(overrideOptions) : readOptionsFromUi();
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

  const snapRgba = new Uint8ClampedArray(imgState.rgba);
  const snapW = imgState.width;
  const snapH = imgState.height;
  const snapMeta = { ...imgState.meta };

  try {
    progress.begin('Starting CEPHA29 landmark detection...');
    const out = await runWorkerDetection(snapRgba, snapW, snapH, opts, runSignal);
    if (snapSeq !== runSeq || runSignal.aborted) {
      progress.reset(runSignal.aborted ? 'Detection cancelled' : 'Detection superseded');
      return null;
    }
    landmarks = out.landmarks;
    const inferenceOptions = {
      backend: out.backend,
      flipHorizontal: Boolean(out.effectiveFlipHorizontal ?? opts.flipHorizontal),
    };
    const effectiveOpts = { ...opts, ...inferenceOptions };
    const runMeta = {
      backend: out.backend,
      inferenceMs: out.inferenceMs,
      autoFlipped: Boolean(out.autoFlipped),
    };
    const { result, files, provenanceObj, msg } = recomputeAndPublish(
      effectiveOpts,
      runMeta,
      snapMeta,
      inferenceOptions,
    );
    progress.end(msg);
    status(msg);
    return {
      result,
      artifacts: Object.entries(files).map(([role, { file }]) => ({ role, file })),
      provenance: provenanceObj,
    };
  } catch (err) {
    if (err?.name === 'AbortError' || runSignal.aborted) {
      progress.reset('Detection cancelled');
      status('Detection cancelled');
      return null;
    }
    progress.reset('Detection failed');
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

$('radiographInput').addEventListener('change', async (e) => {
  try {
    await loadRadiographFiles(e.target.files);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('pixelSpacingMm').addEventListener('change', () => {
  if (!landmarks || !lastRun) return;
  try {
    const opts = readPostprocessOptionsWithInferenceSnapshot();
    const { msg } = recomputeAndPublish(opts, lastRun.runMeta, lastRun.snapMeta, lastRun.inferenceOptions);
    status(`Updated calibration · ${msg}`);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('confidenceThreshold').addEventListener('change', () => {
  if (!landmarks || !lastRun) return;
  try {
    const opts = readPostprocessOptionsWithInferenceSnapshot();
    const { msg } = recomputeAndPublish(opts, lastRun.runMeta, lastRun.snapMeta, lastRun.inferenceOptions);
    status(`Updated confidence threshold · ${msg}`);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('runBtn').addEventListener('click', () => {
  runDetection().catch(() => {});
});

bindFileDrop($('radiographField'), (files) => loadRadiographFiles(files).catch((err) => status(err.message, true)));

const exampleSelector = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      if (!files.length) throw new Error('Example bundle missing radiograph file.');
      const loaded = await loadRadiographFiles(files, signal);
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
renderTracingCanvas();

registerAppAutomation({
  app: APP.id,
  operations: {
    detect: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      const loaded = await loadRadiographFiles(imageFiles(inputs, inputDetails, { image: 'radiograph' }), signal);
      if (!loaded || signal?.aborted) return { artifacts: [], provenance: { cancelled: true } };
      const opts = validateCephAiOptions({
        pixelSpacingMm: parameters.pixelSpacingMm ?? ($('pixelSpacingMm').value.trim() ? Number($('pixelSpacingMm').value) : null),
        confidenceThreshold: parameters.confidenceThreshold ?? DEFAULTS.confidenceThreshold,
        flipHorizontal: parameters.flipHorizontal ?? DEFAULTS.flipHorizontal,
        backend: parameters.backend ?? DEFAULTS.backend,
      });
      if (opts.pixelSpacingMm !== null) $('pixelSpacingMm').value = String(opts.pixelSpacingMm);
      $('confidenceThreshold').value = String(opts.confidenceThreshold);
      $('flipHorizontal').checked = opts.flipHorizontal;
      $('backend').value = opts.backend;

      const out = await runDetection(opts, signal);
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
