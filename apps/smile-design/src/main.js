// Smile Design: Rotation-invariant frontal dental esthetics (Ward 2001 RED & Sarver 2001 smile arc).
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog } from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import {
  buildDentalOutputs,
  canvasToPngBytes,
  computeSliceTransform,
  generateSmileDesignPhantom,
  observeCanvasLifecycle,
  populateSelect,
  resolveThemeCanvasColors,
  syncCanvasDpr,
} from '@neurodesk/dental-core';
import { loadRadiographFile, mountDentalWorkspace } from '@neurodesk/dental-core/workspace';
import {
  APP,
  executeValidatedSmileRun,
  isVerifiedSmilePhantom,
  SMILE_LANDMARK_DEFS,
  VERIFIED_PHANTOM,
} from './config.js';
import {
  buildSmileDesignCsv,
  buildSmileDesignReportJson,
  computeSmileDesign,
} from './core/smileDesign.js';
import { renderSmileDesignReport } from './display.js';
import examples from '../examples.json';

let photoState = null;
let landmarks = {};
let lastTransform = null;
let lastCanvasSize = { w: 760, h: 520 };

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: '#controls',
    viewer: '#viewer',
    status: '#status',
    title: APP.title,
    subtitle: 'Ward RED & Sarver smile arc analysis',
    controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
  }),
  toolbar: createViewerToolbar({
    views: [
      { active: true, id: 'photo', label: 'Smile Overlay' },
      { id: 'report', label: 'Report' },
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
  defaultView: 'photo',
  reportId: 'reportView',
  exampleControlId: 'exampleSlot',
  resultViewForStage: (stage) => (stage === 'snapshot' ? 'photo' : 'report'),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      if (!files.length) throw new Error('Example bundle missing photograph.');
      await loadPhotoFile(files[0], signal);
      assertCurrent();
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
      if (ws.getRun()) renderSmileDesignReport($('reportView'), ws.getRun().result);
    } else {
      renderPhotoCanvas();
    }
  },
});

const { $ } = ws;

function populateLandmarkSelect() {
  populateSelect($('activeLandmark'), SMILE_LANDMARK_DEFS, {
    getValue: (def) => def.id,
    getLabel: (def) => `${def.label}${landmarks[def.id] ? ' ✓' : ''}`,
    preserveValue: true,
  });
}

function renderPhotoCanvas() {
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');
  const { w, h, dpr } = syncCanvasDpr(canvas, {
    minWidth: 320,
    minHeight: 240,
    fallbackWidth: 760,
    fallbackHeight: 520,
  });
  lastCanvasSize = { w, h };
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const colors = resolveThemeCanvasColors(canvas);

  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, w, h);

  if (!photoState) {
    ctx.fillStyle = colors.fg;
    ctx.font = '14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Load a frontal smile photograph (PNG/JPEG).', w / 2, h / 2);
    lastTransform = null;
    return;
  }

  const tr = computeSliceTransform(w, h, photoState.width, photoState.height, { pad: 22 });
  lastTransform = tr;
  ctx.drawImage(photoState.offscreen, tr.ox, tr.oy, tr.drawW, tr.drawH);

  const drawLine = (a, b, color, dashed = false) => {
    if (!a || !b) return;
    const [ax, ay] = tr.toCanvas(a.x, a.y);
    const [bx, by] = tr.toCanvas(b.x, b.y);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    if (dashed) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
    ctx.restore();
  };

  // Reference planes: interpupillary, facial midline, intercommissural, RED verticals
  drawLine(landmarks.pupilRight, landmarks.pupilLeft, colors.info, true);
  drawLine(landmarks.facialMidTop, landmarks.facialMidBot, colors.warn, true);
  drawLine(landmarks.commissureRight, landmarks.commissureLeft, colors.accent, false);
  drawLine(landmarks.tooth11Zenith, landmarks.tooth11Incisal, colors.accent, false);
  drawLine(landmarks.tooth21Zenith, landmarks.tooth21Incisal, colors.accent, false);

  for (const [id, pt] of Object.entries(landmarks)) {
    if (!pt) continue;
    const [px, py] = tr.toCanvas(pt.x, pt.y);
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fillStyle = id.startsWith('pupil') ? colors.info : id.startsWith('commissure') ? colors.warn : colors.accent;
    ctx.fill();
  }
}

ws.onDestroy(
  observeCanvasLifecycle($('canvas'), () => {
    if (ws.getView() === 'photo') renderPhotoCanvas();
  }),
);

$('mmPerPx').addEventListener('input', () => ws.clearRun({ resetView: false }));
$('mmPerPx').addEventListener('change', () => ws.clearRun({ resetView: false }));

$('canvas').addEventListener('click', (e) => {
  if (!photoState || !lastTransform) return;
  const rect = $('canvas').getBoundingClientRect();
  const cx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * lastCanvasSize.w;
  const cy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * lastCanvasSize.h;
  const [ix, iy] = lastTransform.toSlice(cx, cy);
  if (ix < 0 || ix >= photoState.width || iy < 0 || iy >= photoState.height) return;

  const sel = $('activeLandmark');
  const id = sel.value || SMILE_LANDMARK_DEFS[0].id;
  ws.clearRun({ resetView: false });
  landmarks[id] = { x: Number(ix.toFixed(2)), y: Number(iy.toFixed(2)) };

  const curIdx = SMILE_LANDMARK_DEFS.findIndex((d) => d.id === id);
  const nextDef = SMILE_LANDMARK_DEFS[(curIdx + 1) % SMILE_LANDMARK_DEFS.length];
  populateLandmarkSelect();
  sel.value = nextDef.id;
  renderPhotoCanvas();
  ws.status(`Placed ${id} at (${ix.toFixed(1)}, ${iy.toFixed(1)}) px.`);
});

async function loadPhotoFile(file, signal = null) {
  if (!file) return;
  const decoded = await loadRadiographFile(file, { signal });
  if (decoded.format !== 'png' && decoded.format !== 'jpeg') {
    throw new Error(`Unsupported photo format for "${file.name}". Supply a PNG or JPEG frontal smile photograph.`);
  }
  const off = document.createElement('canvas');
  off.width = decoded.width;
  off.height = decoded.height;
  off.getContext('2d').putImageData(new ImageData(decoded.rgba, decoded.width, decoded.height), 0, 0);

  const example = examples.find(
    (item) => Boolean(item.automation?.parameters?.landmarksJson)
      && item.files[0].name === file.name
      && item.files[0].sha256 === decoded.sha256,
  );
  photoState = {
    width: decoded.width,
    height: decoded.height,
    offscreen: off,
    meta: {
      name: file.name,
      sha256: decoded.sha256,
      size: decoded.bytes.byteLength,
      width: decoded.width,
      height: decoded.height,
    },
  };
  ws.syncCommittedFiles('photoInput', [file]);
  ws.setEmptyStateHidden(true);
  landmarks = {};
  ws.clearRun();

  if (isVerifiedSmilePhantom(photoState.meta)) {
    const phantom = generateSmileDesignPhantom();
    landmarks = structuredClone(phantom.landmarks);
    $('mmPerPx').value = String(VERIFIED_PHANTOM.mmPerPx);
    ws.logLine('Verified synthetic frontal smile phantom detected (SHA-256 match); loaded 17 reference landmarks and 0.2 mm/px scale.');
  } else {
    $('mmPerPx').value = '';
    if (example) {
      landmarks = JSON.parse(example.automation.parameters.landmarksJson);
      photoState.meta.source = example.source;
      photoState.meta.attribution = example.description;
      photoState.meta.license = example.license;
      ws.logLine('Guides estimated from the photograph. Check the lip corners and tooth boundaries.');
    }
  }

  populateLandmarkSelect();
  if (example) $('activeLandmark').value = 'commissureRight';
  $('runBtn').disabled = false;
  renderPhotoCanvas();
  ws.status(`Loaded "${file.name}" (${decoded.width}×${decoded.height} px).`);
}

function runAnalysis(overrideOptions = null) {
  const rawScale = overrideOptions && overrideOptions.mmPerPx !== undefined
    ? overrideOptions.mmPerPx
    : $('mmPerPx').value;
  return executeValidatedSmileRun({
    hasPhoto: Boolean(photoState),
    rawScale,
    clearResults: () => ws.clearRun({ resetView: false }),
    beginProgress: () => ws.progress.begin('Computing smile proportions...'),
    onError: (err) => {
      ws.progress.reset('Smile analysis failed');
      ws.status(err instanceof Error ? err.message : String(err), true);
    },
    run: (mmPerPx) => {
      const result = computeSmileDesign(landmarks, { mmPerPx });
      if (photoState.meta.source) {
        result.warnings.push('The Wikimedia photograph has no physical scale. Its initial guides are visual estimates.');
      }

      renderPhotoCanvas();
      const pngBytes = canvasToPngBytes($('canvas'));
      const jsonText = buildSmileDesignReportJson(result, { photo: photoState.meta });
      const csvText = buildSmileDesignCsv(result);
      const { files } = buildDentalOutputs([
        { role: 'snapshot', description: 'Smile Proportions Overlay (PNG)', filename: 'smile-design-overlay.png', kind: 'png', content: pngBytes },
        { role: 'provenance', description: 'Smile Esthetics Report (JSON)', filename: 'smile-design-report.json', kind: 'json', content: jsonText },
        { role: 'metrics', description: 'Smile Metrics Table (CSV)', filename: 'smile-design-metrics.csv', kind: 'csv', content: csvText },
      ]);

      const msg = result.proportions.centralWhRatioPct !== null
        ? `Central W/H ${result.proportions.centralWhRatioPct}% · RED ${result.proportions.redLateralCentralPct ?? '—'}% · Cant ${result.cant.commissureCantDeg ?? '—'}°`
        : `Not measured · ${result.placedCount} landmarks placed`;
      const pub = ws.publishRun(
        { result },
        {
          files,
          provenance: JSON.parse(jsonText),
          renderReport: (el) => renderSmileDesignReport(el, result),
          statusMessage: msg,
        },
      );
      return { result, ...pub };
    },
  });
}

ws.bindFileInput('photoInput', (files) => loadPhotoFile(files[0]), {
  useInputDrop: true,
  cancelExample: false,
});

$('clearLandmarksBtn').addEventListener('click', () => {
  landmarks = {};
  ws.clearRun({ resetView: false });
  populateLandmarkSelect();
  renderPhotoCanvas();
  ws.status('Cleared all smile landmarks.');
});

$('runBtn').addEventListener('click', () => {
  try { runAnalysis(); } catch { /* reported */ }
});

populateLandmarkSelect();
renderPhotoCanvas();

ws.registerAutomation({
  analyze: async ({ inputs, parameters = {} }) => {
    const files = inputs.photo ?? [];
    if (files.length) await loadPhotoFile(files[0]);
    if (parameters.landmarksJson) {
      landmarks = { ...landmarks, ...JSON.parse(parameters.landmarksJson) };
      populateLandmarkSelect();
    }
    if (parameters.mmPerPx !== undefined) {
      $('mmPerPx').value = String(parameters.mmPerPx);
    }
    const out = runAnalysis(parameters.mmPerPx !== undefined ? { mmPerPx: parameters.mmPerPx } : null);
    return { artifacts: out.artifacts, provenance: out.provenance };
  },
});

export default ws.exports();
