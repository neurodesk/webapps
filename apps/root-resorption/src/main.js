// Root Resorption: Linge & Linge (1983) magnification-corrected EARR & Malmgren (1982) grading.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  bindFileInputDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  ProgressManager,
} from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import {
  computeSliceTransform,
  decodeRadiographBytes,
  encodeRgbaToPng,
  generateRootResorptionPhantom,
  grayFloatToRgba,
  isCalibrated,
  readImageFileChecked,
  sha256Hex,
} from '@neurodesk/dental-core';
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

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'Linge & Linge EARR tracker',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

let viewMode = 'compare';
const toolbar = createViewerToolbar({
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
});
toolbar.addEventListener('nd-view-change', ({ detail }) => {
  if (detail.value === 'report' && !session.lastRun) return toolbar.setActive(viewMode);
  viewMode = detail.value;
  updateViewMode();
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
    if (!session.lastRun) return;
    viewMode = stage === 'snapshot' ? 'compare' : 'report';
    toolbar.setActive(viewMode);
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let t1State = null;
let t2State = null;
const loadRevision = { t1: 0, t2: 0 };
let panelTransforms = { t1: null, t2: null };

const session = createResorptionSession({
  onClearResults: () => {
    results.render({});
    $('outputSection').open = false;
    $('reportView').replaceChildren();
    if (viewMode === 'report') {
      viewMode = 'compare';
      toolbar.setActive(viewMode);
      updateViewMode();
    }
  },
});

function status(message, error = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function populateToothSelect() {
  const sel = $('activeTooth');
  const prev = sel.value;
  sel.replaceChildren();
  for (const id of TOOTH_IDS) {
    const opt = document.createElement('option');
    opt.value = id;
    const c1 = Object.keys(session.t1Landmarks[id] || {}).length;
    const c2 = Object.keys(session.t2Landmarks[id] || {}).length;
    opt.textContent = `Tooth ${id} (T1:${c1}/3 · T2:${c2}/3)`;
    sel.append(opt);
  }
  if (prev && TOOTH_IDS.includes(prev)) sel.value = prev;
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
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(400, Math.round(rect.width || canvas.width || 820));
  const h = Math.max(260, Math.round(rect.height || canvas.height || 520));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  const cs = getComputedStyle(document.documentElement);
  const bg = cs.getPropertyValue('--nd-color-viewer-bg').trim() || '#11161d';
  const fg = cs.getPropertyValue('--nd-color-text').trim() || '#e5e7eb';
  const border = cs.getPropertyValue('--nd-color-border').trim() || '#334155';
  const accent = cs.getPropertyValue('--nd-color-primary').trim() || '#16a34a';

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const halfW = Math.floor(w / 2);
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(halfW, 0);
  ctx.lineTo(halfW, h);
  ctx.stroke();

  panelTransforms = { t1: null, t2: null };

  const drawPanel = (key, st, lms, xOffset, panelW, label) => {
    ctx.fillStyle = fg;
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
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
      }
      if (pts.cej && pts.apex) {
        const [ax, ay] = shifted.toCanvas(pts.cej.x, pts.cej.y);
        const [bx, by] = shifted.toCanvas(pts.apex.x, pts.apex.y);
        ctx.strokeStyle = accent;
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
        ctx.fillStyle = role === 'apex' ? accent : role === 'cej' ? '#f59e0b' : '#38bdf8';
        ctx.fill();
        ctx.fillStyle = fg;
        ctx.font = '10px Inter, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(`${toothId}:${role[0].toUpperCase()}`, px + 5, py - 3);
      }
    }
  };

  drawPanel('t1', t1State, session.t1Landmarks, 0, halfW, 'Baseline (T1)');
  drawPanel('t2', t2State, session.t2Landmarks, halfW, w - halfW, 'Follow-up (T2)');
}

function updateViewMode() {
  $('canvas').hidden = viewMode !== 'compare';
  $('reportView').hidden = viewMode !== 'report';
  if (viewMode === 'compare') renderCompareCanvas();
  if (viewMode === 'report' && session.lastRun) renderRootResorptionReport($('reportView'), session.lastRun.result);
}

$('t1MmPerPx').addEventListener('input', () => session.handleScaleChange());
$('t1MmPerPx').addEventListener('change', () => session.handleScaleChange());

$('canvas').addEventListener('click', (e) => {
  const rect = $('canvas').getBoundingClientRect();
  const cx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * $('canvas').width;
  const cy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * $('canvas').height;
  const halfW = Math.floor($('canvas').width / 2);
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
  status(`Placed ${isT1 ? 'T1' : 'T2'} tooth ${toothId} ${role} at (${ix.toFixed(1)}, ${iy.toFixed(1)}) px.`);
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
    files.some(file => file.role === 'baseline' && file.sha256 === t1State.meta.sha256)
    && files.some(file => file.role === 'followup' && file.sha256 === t2State.meta.sha256));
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
    log.log('Verified synthetic T1/T2 periapical pair detected (SHA-256 match); loaded reference tooth 11 & 21 landmarks and 0.1 mm/px calibration.');
  }
}

async function loadRadiograph(file, slot, signal) {
  const revision = ++loadRevision[slot];
  let state = null;
  if (file) {
    const bytes = await readImageFileChecked(file);
    const sha256 = await sha256Hex(bytes);
    const img = await decodeRadiographBytes(bytes, file.name);
    signal?.throwIfAborted();
    if (revision !== loadRevision[slot]) return;
    state = {
      img,
      offscreen: radiographToOffscreen(img),
      meta: { name: file.name, sha256, size: bytes.byteLength, width: img.width, height: img.height },
    };
  }
  // Undo can return either slot to empty while the other stays loaded.
  if (slot === 't1') {
    t1State = state;
    session.t1Landmarks = {};
    const img = state?.img;
    if (img && isCalibrated(img.calibration) && Number.isFinite(img.calibration.mmPerPixel)) {
      $('t1MmPerPx').value = String(Number(img.calibration.mmPerPixel.toFixed(4)));
      log.log(`Extracted T1 calibration (${img.calibration.kind}: ${img.calibration.mmPerPixel.toFixed(4)} mm/px).`);
    } else {
      $('t1MmPerPx').value = '';
    }
  } else {
    t2State = state;
    session.t2Landmarks = {};
  }
  const input = $(`${slot}Input`);
  input.value = '';
  input.dispatchEvent(new CustomEvent('nd-files', { bubbles: true, detail: { files: file ? [file] : [] } }));
  $('emptyState').hidden = Boolean(t1State || t2State);
  session.clearResults();
  loadPairGuides();
  populateToothSelect();
  updateRunButton();
  viewMode = 'compare';
  toolbar.setActive(viewMode);
  updateViewMode();
  if (state) status(`Loaded ${slot.toUpperCase()} "${file.name}" (${state.img.width}×${state.img.height} px).`);
  else status(t1State || t2State ? `Cleared ${slot.toUpperCase()}.` : 'Drag and drop files');
}

function runAnalysis(overrideOptions = null) {
  const rawScale = overrideOptions && overrideOptions.t1MmPerPx !== undefined
    ? overrideOptions.t1MmPerPx
    : $('t1MmPerPx').value;
  return session.executeValidatedRun({
    hasInputs: Boolean(t1State && t2State),
    rawScale,
    beginProgress: () => progress.begin('Computing Linge & Linge root resorption...'),
    onError: (err) => {
      progress.reset('Measurement failed');
      status(err instanceof Error ? err.message : String(err), true);
    },
    run: (t1MmPerPx) => {
      const result = computeRootResorption(session.t1Landmarks, session.t2Landmarks, { t1MmPerPx });
      const example = publishedPair();
      if (example) {
        result.warnings.unshift('The starting landmarks are estimates on published figures. Projection and landmark placement affect the apparent shortening. The article does not validate this measurement.');
      }
      session.lastRun = { result };

      renderCompareCanvas();
      const ctx = $('canvas').getContext('2d');
      const imgData = ctx.getImageData(0, 0, $('canvas').width, $('canvas').height);
      const pngBytes = encodeRgbaToPng(imgData.data, $('canvas').width, $('canvas').height);

      const jsonText = buildRootResorptionReportJson(result, {
        baselineT1: t1State.meta,
        followupT2: t2State.meta,
      });
      const csvText = buildRootResorptionCsv(result);

      const files = {
        snapshot: {
          description: 'T1/T2 Annotated Comparison (PNG)',
          file: new File([pngBytes], 'root-resorption-comparison.png', { type: 'image/png' }),
        },
        provenance: {
          description: 'EARR Measurement Report (JSON)',
          file: new File([jsonText], 'root-resorption-report.json', { type: 'application/json' }),
        },
        metrics: {
          description: 'EARR Per-Tooth Table (CSV)',
          file: new File([csvText], 'root-resorption-metrics.csv', { type: 'text/csv' }),
        },
      };

      results.render(files);
      $('outputSection').open = true;
      renderRootResorptionReport($('reportView'), result);
      const msg = example && result.measuredCount > 0
        ? `Example · Apparent shortening ${result.summary.maxShorteningPct}% · Review projection and landmarks`
        : result.measuredCount > 0
        ? `Measured ${result.measuredCount} tooth/teeth · Max shortening ${result.summary.maxShorteningPct}%${result.summary.maxShorteningMm !== null ? ` (${result.summary.maxShorteningMm} mm)` : ''}`
        : 'Not measured · Place T1 & T2 landmarks for at least one tooth';
      progress.end(msg);
      status(msg);
      return {
        result,
        artifacts: Object.entries(files).map(([role, { file }]) => ({ role, file })),
        provenance: JSON.parse(jsonText),
      };
    },
  });
}

$('t1Input').addEventListener('change', async (e) => {
  try {
    await loadRadiograph(e.target.files?.[0], 't1');
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('t2Input').addEventListener('change', async (e) => {
  try {
    await loadRadiograph(e.target.files?.[0], 't2');
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('clearLandmarksBtn').addEventListener('click', () => {
  session.clearLandmarks();
  populateToothSelect();
  renderCompareCanvas();
  status('Cleared all tooth landmarks.');
});

$('runBtn').addEventListener('click', () => {
  try { runAnalysis(); } catch { /* reported */ }
});

bindFileInputDrop($('t1Input'), (err) => status(err.message, true));
bindFileInputDrop($('t2Input'), (err) => status(err.message, true));

const exampleSelector = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    progress.begin(`Downloading ${example.label}...`);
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
};

populateToothSelect();
updateRunButton();
renderCompareCanvas();

registerAppAutomation({
  app: APP.id,
  operations: {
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
  },
});

window.addEventListener('pagehide', () => {
  exampleSelector.destroy?.();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
