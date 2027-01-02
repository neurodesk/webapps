// Root Resorption: Linge & Linge (1983) magnification-corrected EARR & Malmgren (1982) grading.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { bindFileInputDrop, createConsole, createInfoDialog } from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import {
  buildDentalOutputs,
  canvasToPngBytes,
  computeSliceTransform,
  generateRootResorptionPhantom,
  grayFloatToRgba,
  isCalibrated,
  observeCanvasLifecycle,
  populateSelect,
  resolveThemeCanvasColors,
  syncCanvasDpr,
} from '@neurodesk/dental-core';
import { loadRadiographFile, mountDentalWorkspace } from '@neurodesk/dental-core/workspace';
import {
  APP,
  createResorptionSession,
  isVerifiedRootResorptionPair,
  POINT_ROLES,
  TOOTH_IDS,
  VERIFIED_PHANTOM,
} from './config.js';
import {
  buildRootResorptionCsv,
  buildRootResorptionReportJson,
  computeRootResorption,
} from './core/rootResorption.js';
import { renderRootResorptionReport } from './display.js';
import examples from '../examples.json';

let t1State = null;
let t2State = null;
const loadRevision = { t1: 0, t2: 0 };
let panelTransforms = { t1: null, t2: null };
let lastCanvasSize = { w: 820, h: 520 };

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: '#controls',
    viewer: '#viewer',
    status: '#status',
    title: APP.title,
    subtitle: 'Linge & Linge EARR tracker',
    controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
  }),
  toolbar: createViewerToolbar({
    views: [
      { active: true, id: 'compare', label: 'T1 / T2 Compare' },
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
  defaultView: 'compare',
  reportId: 'reportView',
  exampleControlId: 'exampleSlot',
  resultViewForStage: (stage) => (stage === 'snapshot' ? 'compare' : 'report'),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      const f1 = files.find((f) => /t1/i.test(f.name)) || files[0];
      const f2 = files.find((f) => /t2/i.test(f.name)) || files[1];
      if (!f1 || !f2) throw new Error('Example bundle missing T1 or T2 radiograph.');
      await loadRadiograph(f1, 't1', signal);
      assertCurrent();
      await loadRadiograph(f2, 't2', signal);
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
      if (session.lastRun) renderRootResorptionReport($('reportView'), session.lastRun.result);
    } else {
      renderCompareCanvas();
    }
  },
});

const { $ } = ws;

const session = createResorptionSession({
  onClearResults: () => ws.clearRun({ resetView: false }),
});

function populateToothSelect() {
  populateSelect($('activeTooth'), TOOTH_IDS, {
    getValue: (id) => id,
    getLabel: (id) => {
      const c1 = Object.keys(session.t1Landmarks[id] || {}).length;
      const c2 = Object.keys(session.t2Landmarks[id] || {}).length;
      return `Tooth ${id} (T1:${c1}/3 · T2:${c2}/3)`;
    },
    preserveValue: true,
  });
}

function updateRunButton() {
  $('runBtn').disabled = !(t1State && t2State);
}

function radiographToOffscreen(img) {
  const rgba = grayFloatToRgba(img.gray, img.width, img.height);
  const off = document.createElement('canvas');
  off.width = img.width;
  off.height = img.height;
  off.getContext('2d').putImageData(new ImageData(rgba, img.width, img.height), 0, 0);
  return off;
}

function renderCompareCanvas() {
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');
  const { w, h, dpr } = syncCanvasDpr(canvas, {
    minWidth: 400,
    minHeight: 260,
    fallbackWidth: 820,
    fallbackHeight: 520,
  });
  lastCanvasSize = { w, h };
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const colors = resolveThemeCanvasColors(canvas);

  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, w, h);

  const halfW = Math.floor(w / 2);
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(halfW, 0);
  ctx.lineTo(halfW, h);
  ctx.stroke();

  panelTransforms = { t1: null, t2: null };

  const drawPanel = (key, st, lms, xOffset, panelW, label) => {
    ctx.fillStyle = colors.fg;
    ctx.font = '12px Inter, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(label, xOffset + 12, 18);

    if (!st) {
      ctx.textAlign = 'center';
      ctx.fillText(`Load ${label}`, xOffset + panelW / 2, h / 2);
      return;
    }

    const tr = computeSliceTransform(panelW, h, st.img.width, st.img.height, { pad: 26 });
    const shifted = {
      ox: xOffset + tr.ox,
      oy: tr.oy,
      drawW: tr.drawW,
      drawH: tr.drawH,
      toCanvas: (x, y) => {
        const [cx, cy] = tr.toCanvas(x, y);
        return [xOffset + cx, cy];
      },
      toImage: (cx, cy) => tr.toSlice(cx - xOffset, cy),
    };
    panelTransforms[key] = shifted;

    ctx.drawImage(st.offscreen, shifted.ox, shifted.oy, shifted.drawW, shifted.drawH);

    // Draw placed tooth axes and landmark points
    for (const [toothId, pts] of Object.entries(lms)) {
      if (pts.incisal && pts.cej) {
        const [ax, ay] = shifted.toCanvas(pts.incisal.x, pts.incisal.y);
        const [bx, by] = shifted.toCanvas(pts.cej.x, pts.cej.y);
        ctx.strokeStyle = colors.info;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
      }
      if (pts.cej && pts.apex) {
        const [ax, ay] = shifted.toCanvas(pts.cej.x, pts.cej.y);
        const [bx, by] = shifted.toCanvas(pts.apex.x, pts.apex.y);
        ctx.strokeStyle = colors.accent;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
      }
      for (const role of POINT_ROLES) {
        const p = pts[role];
        if (!p) continue;
        const [px, py] = shifted.toCanvas(p.x, p.y);
        ctx.beginPath();
        ctx.arc(px, py, 4, 0, Math.PI * 2);
        ctx.fillStyle = role === 'apex' ? colors.accent : role === 'cej' ? colors.warn : colors.info;
        ctx.fill();
        ctx.fillStyle = colors.fg;
        ctx.font = '10px Inter, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(`${toothId}:${role[0].toUpperCase()}`, px + 5, py - 3);
      }
    }
  };

  drawPanel('t1', t1State, session.t1Landmarks, 0, halfW, 'Baseline (T1)');
  drawPanel('t2', t2State, session.t2Landmarks, halfW, w - halfW, 'Follow-up (T2)');
}

ws.onDestroy(
  observeCanvasLifecycle($('canvas'), () => {
    if (ws.getView() === 'compare') renderCompareCanvas();
  }),
);

$('t1MmPerPx').addEventListener('input', () => session.handleScaleChange());
$('t1MmPerPx').addEventListener('change', () => session.handleScaleChange());

$('canvas').addEventListener('click', (e) => {
  const rect = $('canvas').getBoundingClientRect();
  const cx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * lastCanvasSize.w;
  const cy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * lastCanvasSize.h;
  const halfW = Math.floor(lastCanvasSize.w / 2);
  const isT1 = cx < halfW;
  const st = isT1 ? t1State : t2State;
  const tr = isT1 ? panelTransforms.t1 : panelTransforms.t2;
  if (!st || !tr) return;

  const [ix, iy] = tr.toImage(cx, cy);
  if (ix < 0 || ix >= st.img.width || iy < 0 || iy >= st.img.height) return;

  const toothId = $('activeTooth').value || TOOTH_IDS[0];
  const role = $('activePoint').value || 'incisal';
  session.placePoint(isT1 ? 't1' : 't2', toothId, role, { x: ix, y: iy });

  // Advance point role automatically for fast picking
  const nextIdx = (POINT_ROLES.indexOf(role) + 1) % POINT_ROLES.length;
  $('activePoint').value = POINT_ROLES[nextIdx];

  populateToothSelect();
  renderCompareCanvas();
  ws.status(`Placed ${isT1 ? 'T1' : 'T2'} tooth ${toothId} ${role} at (${ix.toFixed(1)}, ${iy.toFixed(1)}) px.`);
});

function applyLandmarks(json) {
  const parsed = JSON.parse(json);
  if (parsed.t1) session.t1Landmarks = parsed.t1;
  if (parsed.t2) session.t2Landmarks = parsed.t2;
  populateToothSelect();
}

function publishedPair() {
  if (!t1State || !t2State) return;
  return examples.find(({ files }) =>
    files.some((file) => file.role === 'baseline' && file.sha256 === t1State.meta.sha256)
    && files.some((file) => file.role === 'followup' && file.sha256 === t2State.meta.sha256));
}

function loadPairGuides() {
  if (!t1State || !t2State) return;
  const pair = publishedPair();
  if (pair?.automation?.parameters.landmarksJson) {
    applyLandmarks(pair.automation.parameters.landmarksJson);
    $('activeTooth').value = Object.keys(session.t1Landmarks)[0];
    $('t1MmPerPx').value = '';
    return;
  }
  if (isVerifiedRootResorptionPair(t1State.meta, t2State.meta)) {
    const phantom = generateRootResorptionPhantom();
    session.t1Landmarks = structuredClone(phantom.t1Landmarks);
    session.t2Landmarks = structuredClone(phantom.t2Landmarks);
    $('t1MmPerPx').value = String(VERIFIED_PHANTOM.t1MmPerPx);
    populateToothSelect();
    ws.logLine('Verified synthetic T1/T2 periapical pair detected (SHA-256 match); loaded reference tooth 11 & 21 landmarks and 0.1 mm/px calibration.');
  }
}

async function loadRadiograph(file, slot, signal = null) {
  const revision = ++loadRevision[slot];
  let state = null;
  if (file) {
    const img = await loadRadiographFile(file, { signal });
    if (revision !== loadRevision[slot]) return;
    state = {
      img,
      offscreen: radiographToOffscreen(img),
      meta: {
        name: file.name,
        sha256: img.sha256,
        size: img.bytes.byteLength,
        width: img.width,
        height: img.height,
      },
    };
  }
  // Undo can return either slot to empty while the other stays loaded.
  if (slot === 't1') {
    t1State = state;
    session.t1Landmarks = {};
    const img = state?.img;
    if (img && isCalibrated(img.calibration) && Number.isFinite(img.calibration.mmPerPixel)) {
      $('t1MmPerPx').value = String(Number(img.calibration.mmPerPixel.toFixed(4)));
      ws.logLine(`Extracted T1 calibration (${img.calibration.kind}: ${img.calibration.mmPerPixel.toFixed(4)} mm/px).`);
    } else {
      $('t1MmPerPx').value = '';
    }
  } else {
    t2State = state;
    session.t2Landmarks = {};
  }
  const input = $(`${slot}Input`);
  input.value = '';
  ws.syncCommittedFiles(input, file ? [file] : []);
  ws.setEmptyStateHidden(Boolean(t1State || t2State));
  session.clearResults();
  loadPairGuides();
  populateToothSelect();
  updateRunButton();
  ws.setView('compare');
  if (state) ws.status(`Loaded ${slot.toUpperCase()} "${file.name}" (${state.img.width}×${state.img.height} px).`);
  else ws.status(t1State || t2State ? `Cleared ${slot.toUpperCase()}.` : 'Drag and drop files');
}

function runAnalysis(overrideOptions = null) {
  const rawScale = overrideOptions && overrideOptions.t1MmPerPx !== undefined
    ? overrideOptions.t1MmPerPx
    : $('t1MmPerPx').value;
  return session.executeValidatedRun({
    hasInputs: Boolean(t1State && t2State),
    rawScale,
    beginProgress: () => ws.progress.begin('Computing Linge & Linge root resorption...'),
    onError: (err) => {
      ws.progress.reset('Measurement failed');
      ws.status(err instanceof Error ? err.message : String(err), true);
    },
    run: (t1MmPerPx) => {
      const result = computeRootResorption(session.t1Landmarks, session.t2Landmarks, { t1MmPerPx });
      const example = publishedPair();
      if (example) {
        result.warnings.unshift('The starting landmarks are estimates on published figures. Projection and landmark placement affect the apparent shortening. The article does not validate this measurement.');
      }
      session.lastRun = { result };

      renderCompareCanvas();
      const pngBytes = canvasToPngBytes($('canvas'));
      const jsonText = buildRootResorptionReportJson(result, {
        baselineT1: t1State.meta,
        followupT2: t2State.meta,
      });
      const csvText = buildRootResorptionCsv(result);
      const { files } = buildDentalOutputs([
        { role: 'snapshot', description: 'T1/T2 Annotated Comparison (PNG)', filename: 'root-resorption-comparison.png', kind: 'png', content: pngBytes },
        { role: 'provenance', description: 'EARR Measurement Report (JSON)', filename: 'root-resorption-report.json', kind: 'json', content: jsonText },
        { role: 'metrics', description: 'EARR Per-Tooth Table (CSV)', filename: 'root-resorption-metrics.csv', kind: 'csv', content: csvText },
      ]);

      const msg = example && result.measuredCount > 0
        ? `Example · Apparent shortening ${result.summary.maxShorteningPct}% · Review projection and landmarks`
        : result.measuredCount > 0
          ? `Measured ${result.measuredCount} tooth/teeth · Max shortening ${result.summary.maxShorteningPct}%${result.summary.maxShorteningMm !== null ? ` (${result.summary.maxShorteningMm} mm)` : ''}`
          : 'Not measured · Place T1 & T2 landmarks for at least one tooth';
      const pub = ws.publishRun(
        { result },
        {
          files,
          provenance: JSON.parse(jsonText),
          renderReport: (el) => renderRootResorptionReport(el, result),
          statusMessage: msg,
        },
      );
      return { result, ...pub };
    },
  });
}

for (const slot of ['t1', 't2']) {
  const input = $(`${slot}Input`);
  input.addEventListener('change', async (e) => {
    try {
      await loadRadiograph(e.target.files?.[0], slot);
    } catch (err) {
      ws.status(err instanceof Error ? err.message : String(err), true);
    }
  });
  const dropBinding = bindFileInputDrop(input, (err) => ws.status(err.message, true));
  ws.onDestroy(() => dropBinding?.destroy?.());
}

$('clearLandmarksBtn').addEventListener('click', () => {
  session.clearLandmarks();
  populateToothSelect();
  renderCompareCanvas();
  ws.status('Cleared all tooth landmarks.');
});

$('runBtn').addEventListener('click', () => {
  try { runAnalysis(); } catch { /* reported */ }
});

populateToothSelect();
updateRunButton();
renderCompareCanvas();

ws.registerAutomation({
  analyze: async ({ inputs, parameters = {} }) => {
    const f1 = inputs.baseline ?? [];
    const f2 = inputs.followup ?? [];
    if (f1.length) await loadRadiograph(f1[0], 't1');
    if (f2.length) await loadRadiograph(f2[0], 't2');
    if (parameters.landmarksJson) applyLandmarks(parameters.landmarksJson);
    if (parameters.t1MmPerPx !== undefined) {
      $('t1MmPerPx').value = String(parameters.t1MmPerPx);
    }
    const out = runAnalysis(parameters.t1MmPerPx !== undefined ? { t1MmPerPx: parameters.t1MmPerPx } : null);
    return { artifacts: out.artifacts, provenance: out.provenance };
  },
});

export default ws.exports();
