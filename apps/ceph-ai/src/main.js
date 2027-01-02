// Ceph AI: automatic 29-landmark HRNet-W32 lateral cephalogram tracing & cephalometric analysis.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog } from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { imageFiles } from '@neurodesk/webapp-components/automation';
import {
  buildDentalOutputs,
  calibrationFromPixelsPerMm,
  canvasToPngBytes,
  isCalibrated,
  observeCanvasLifecycle,
  resolveThemeCanvasColors,
  syncCanvasDpr,
  uncalibrated,
} from '@neurodesk/dental-core';
import {
  createPersistentWorker,
  loadRadiographFile,
  mountDentalWorkspace,
} from '@neurodesk/dental-core/workspace';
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
import workerUrl from './worker.js?worker&url';
import examples from '../examples.json';

let imgState = null; // { rgba, width, height, bitmapCanvas, meta, dicomCalibration, dicomSpacingXY }
let landmarks = null; // symbol -> { symbol, name, group, x, y, confidence, lowConfidence, refined }
let isRunning = false;
let activeRunCancel = null;
let runSeq = 0;
let loadSeq = 0;
let drawTransform = null; // { ox, oy, scale, w, h }
let draggingSymbol = null;

const aiWorker = createPersistentWorker(workerUrl, {
  errorLabel: 'Worker error during CEPHA29 inference',
});

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: '#controls',
    viewer: '#viewer',
    status: '#status',
    title: APP.title,
    subtitle: '29-Landmark HRNet-W32 · Steiner · Tweed · McNamara',
    controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: 'tracing', label: 'Tracing', active: true },
      { id: 'report', label: 'Report', disabled: true },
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
  defaultView: 'tracing',
  reportId: 'reportView',
  exampleControlId: 'exampleSlot',
  resultViewForStage: (stage) => (stage === 'tracing' ? 'tracing' : 'report'),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      if (!files.length) throw new Error('Example bundle missing radiograph file.');
      const loaded = await loadRadiographFiles(files, signal);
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
      if (run) renderCephAiReport($('reportView'), run.result, run.runMeta);
    } else {
      renderTracingCanvas();
    }
  },
  onCancel: () => abortActiveRun(),
});

const { $ } = ws;

function syncViewTabs() {
  ws.syncTabDisabled('report', !ws.getRun());
}

function updateRunButton() {
  $('runBtn').disabled = !imgState || isRunning;
}

function abortActiveRun() {
  activeRunCancel?.();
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
  const { w, h, dpr } = syncCanvasDpr(canvas, {
    minWidth: 400,
    minHeight: 280,
    fallbackWidth: 760,
    fallbackHeight: 520,
  });
  const colors = resolveThemeCanvasColors(canvas);

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, w, h);

  if (!imgState) {
    drawTransform = null;
    ctx.fillStyle = colors.fg;
    ctx.font = '14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Load a lateral cephalogram or select the Aariz clinical example.', w / 2, h / 2);
    ctx.restore();
    return;
  }

  const pad = 16;
  const scale = Math.min((w - 2 * pad) / imgState.width, (h - 2 * pad) / imgState.height);
  const drawW = imgState.width * scale;
  const drawH = imgState.height * scale;
  const ox = (w - drawW) * 0.5;
  const oy = (h - drawH) * 0.5;
  drawTransform = { ox, oy, scale, w, h };

  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(imgState.bitmapCanvas, ox, oy, drawW, drawH);

  if (!landmarks) {
    ctx.restore();
    return;
  }

  const toCanvas = (p) => [ox + p.x * scale, oy + p.y * scale];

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
            : colors.accent;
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

const stopCanvasObserve = observeCanvasLifecycle($('canvas'), () => {
  if (ws.getView() === 'tracing') renderTracingCanvas();
});

ws.onDestroy(() => {
  abortActiveRun();
  aiWorker.destroy();
  stopCanvasObserve();
});

function buildResultFiles(result, snapMeta) {
  renderTracingCanvas();
  const pngBytes = canvasToPngBytes($('canvas'));
  const jsonText = buildCephAiReportJson(result, { radiograph: snapMeta });
  const csvText = buildCephAiCsv(result);
  const stem = snapMeta.name.replace(/\.[^.]+$/, '');

  const { files } = buildDentalOutputs([
    { role: 'tracing', description: 'Annotated 29-Landmark Cephalometric Tracing (PNG)', filename: `${stem}_ceph-ai-tracing.png`, kind: 'png', content: pngBytes },
    { role: 'provenance', description: 'Cephalometric Analysis & Landmarks Report (JSON)', filename: `${stem}_ceph-ai-report.json`, kind: 'json', content: jsonText },
    { role: 'metrics', description: 'Cephalometric Measurements & Landmarks (CSV)', filename: `${stem}_ceph-ai-metrics.csv`, kind: 'csv', content: csvText },
  ]);
  return { files, provenanceObj: JSON.parse(jsonText) };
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
  const { files, provenanceObj } = buildResultFiles(result, snapMeta);
  const pub = ws.publishRun(
    { result, runMeta, snapMeta, inferenceOptions },
    {
      files,
      provenance: provenanceObj,
      renderReport: (el) => renderCephAiReport(el, result, runMeta),
      statusMessage: '',
    },
  );
  syncViewTabs();
  const s = result.summary;
  const msg = `Detected ${s.detectedLandmarks} landmarks · SNA ${s.snaDeg ?? '—'}° · SNB ${s.snbDeg ?? '—'}° · ANB ${s.anbDeg ?? '—'}° (${s.skeletalClass})`;
  return { result, artifacts: pub.artifacts, provenanceObj, msg };
}

function readPostprocessOptionsWithInferenceSnapshot() {
  const snap = ws.getRun()?.inferenceOptions || {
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

function pointerToImage(e) {
  if (!drawTransform || !imgState) return null;
  const rect = $('canvas').getBoundingClientRect();
  const cx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * drawTransform.w;
  const cy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * drawTransform.h;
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
  const run = ws.getRun();
  if (!draggingSymbol || !run) {
    draggingSymbol = null;
    return;
  }
  const sym = draggingSymbol;
  draggingSymbol = null;
  try {
    const opts = readPostprocessOptionsWithInferenceSnapshot();
    const { msg } = recomputeAndPublish(opts, run.runMeta, run.snapMeta, run.inferenceOptions);
    ws.status(`Refined ${sym} · ${msg}`);
  } catch (err) {
    ws.status(err instanceof Error ? err.message : String(err), true);
  }
}

$('canvas').addEventListener('pointerup', finishDrag);
$('canvas').addEventListener('pointercancel', finishDrag);

async function loadRadiographFiles(files, signal = null) {
  const list = Array.from(files || []);
  if (!list.length) return false;
  const myLoadSeq = ++loadSeq;
  const file = list[0];
  const loaded = await loadRadiographFile(file, { signal });
  if (myLoadSeq !== loadSeq || signal?.aborted) return false;

  const off = document.createElement('canvas');
  off.width = loaded.width;
  off.height = loaded.height;
  off.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(loaded.rgba), loaded.width, loaded.height), 0, 0);

  const dicomSpacingXY = extractDicomPixelSpacingXY(loaded.meta);

  runSeq += 1;
  abortActiveRun();
  imgState = {
    rgba: loaded.rgba,
    width: loaded.width,
    height: loaded.height,
    bitmapCanvas: off,
    meta: { name: file.name, sha256: loaded.sha256, size: loaded.bytes.byteLength, width: loaded.width, height: loaded.height },
    dicomCalibration: loaded.calibration,
    dicomSpacingXY,
  };
  ws.syncCommittedFiles('radiographInput', [file]);
  landmarks = null;
  ws.clearRun({ resetView: false });
  syncViewTabs();
  ws.setEmptyStateHidden(true);

  if (isVerifiedAarizExample(imgState.meta)) {
    $('pixelSpacingMm').value = String(VERIFIED_AARIZ_EXAMPLE.pixelSpacingMm);
    ws.logLine(`Verified Aariz clinical lateral cephalogram detected (${VERIFIED_AARIZ_EXAMPLE.pixelSpacingMm} mm/px; ${VERIFIED_AARIZ_EXAMPLE.citation}).`);
  } else if (dicomSpacingXY?.anisotropic) {
    $('pixelSpacingMm').value = '';
    ws.logLine(`Loaded anisotropic DICOM spacing (${dicomSpacingXY.note}); physical row/column scaling will be applied to angular and linear metrics.`);
  } else if (loaded.calibration && isCalibrated(loaded.calibration)) {
    $('pixelSpacingMm').value = String(loaded.calibration.mmPerPixel);
    ws.logLine(`Loaded DICOM pixel spacing calibration: ${loaded.calibration.mmPerPixel} mm/px.`);
  } else {
    $('pixelSpacingMm').value = '';
  }

  $('fileInfo').textContent = `${file.name} (${loaded.width}×${loaded.height} px)`;
  updateRunButton();
  renderTracingCanvas();
  ws.status(`Loaded lateral cephalogram "${file.name}" (${loaded.width}×${loaded.height} px).`);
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
    ws.progress.begin('Starting CEPHA29 landmark detection...');
    const out = await aiWorker.run(
      { rgba: snapRgba, width: snapW, height: snapH, options: opts },
      {
        signal: runSignal,
        onProgress: (pct, message) => {
          const frac = Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : 0;
          ws.progress.setProgress(frac, message);
        },
        onLog: (message) => ws.logLine(message),
      },
    );
    if (snapSeq !== runSeq || runSignal.aborted) {
      ws.progress.reset(runSignal.aborted ? 'Detection cancelled' : 'Detection superseded');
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
    const { result, artifacts, provenanceObj, msg } = recomputeAndPublish(
      effectiveOpts,
      runMeta,
      snapMeta,
      inferenceOptions,
    );
    ws.progress.end(msg);
    ws.status(msg);
    return { result, artifacts, provenance: provenanceObj };
  } catch (err) {
    if (err?.name === 'AbortError' || runSignal.aborted) {
      ws.progress.reset('Detection cancelled');
      ws.status('Detection cancelled');
      return null;
    }
    aiWorker.reset();
    ws.progress.reset('Detection failed');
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

ws.bindFileInput('radiographInput', (files) => loadRadiographFiles(files), {
  dropZone: 'radiographField',
  cancelExample: false,
  onDropError: (err) => ws.status(err instanceof Error ? err.message : String(err), true),
});

$('pixelSpacingMm').addEventListener('change', () => {
  const run = ws.getRun();
  if (!landmarks || !run) return;
  try {
    const opts = readPostprocessOptionsWithInferenceSnapshot();
    const { msg } = recomputeAndPublish(opts, run.runMeta, run.snapMeta, run.inferenceOptions);
    ws.status(`Updated calibration · ${msg}`);
  } catch (err) {
    ws.status(err instanceof Error ? err.message : String(err), true);
  }
});

$('confidenceThreshold').addEventListener('change', () => {
  const run = ws.getRun();
  if (!landmarks || !run) return;
  try {
    const opts = readPostprocessOptionsWithInferenceSnapshot();
    const { msg } = recomputeAndPublish(opts, run.runMeta, run.snapMeta, run.inferenceOptions);
    ws.status(`Updated confidence threshold · ${msg}`);
  } catch (err) {
    ws.status(err instanceof Error ? err.message : String(err), true);
  }
});

$('runBtn').addEventListener('click', () => {
  runDetection().catch(() => {});
});

updateRunButton();
syncViewTabs();
renderTracingCanvas();

ws.registerAutomation({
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
    ws.applyFormValues(
      [
        { key: 'confidenceThreshold', type: 'number' },
        { key: 'flipHorizontal', type: 'boolean' },
        { key: 'backend', type: 'string' },
      ],
      opts,
    );

    const out = await runDetection(opts, signal);
    if (!out) return { artifacts: [], provenance: { cancelled: true } };
    return { artifacts: out.artifacts, provenance: out.provenance };
  },
});

export default ws.exports();
