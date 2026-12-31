// Smile Design: Rotation-invariant frontal dental esthetics (Ward 2001 RED & Sarver 2001 smile arc).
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
  generateSmileDesignPhantom,
  readImageFileChecked,
  sha256Hex,
} from '@neurodesk/dental-core';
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

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'Ward RED & Sarver smile arc analysis',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

let viewMode = 'photo';
const toolbar = createViewerToolbar({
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
});
toolbar.addEventListener('nd-view-change', ({ detail }) => {
  if (detail.value === 'report' && !lastRun) return toolbar.setActive(viewMode);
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
    if (!lastRun) return;
    viewMode = stage === 'snapshot' ? 'photo' : 'report';
    toolbar.setActive(viewMode);
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let photoState = null;
let landmarks = {};
let lastRun = null;
let lastTransform = null;

function status(message, error = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function populateLandmarkSelect() {
  const sel = $('activeLandmark');
  const prev = sel.value;
  sel.replaceChildren();
  for (const def of SMILE_LANDMARK_DEFS) {
    const opt = document.createElement('option');
    opt.value = def.id;
    const placed = Boolean(landmarks[def.id]);
    opt.textContent = `${def.label}${placed ? ' ✓' : ''}`;
    sel.append(opt);
  }
  if (prev && SMILE_LANDMARK_DEFS.some((d) => d.id === prev)) sel.value = prev;
}

async function decodeColorPhoto(bytes, filename) {
  const isPng = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!isPng && !isJpeg) {
    throw new Error(`Unsupported photo format for "${filename}". Supply a PNG or JPEG frontal smile photograph.`);
  }
  // Use shared hardened decoder: enforces PNG IDAT inflation budget, expands indexed/palette & low-bit PNGs,
  // preserves 16-bit & alpha channels, and applies JPEG EXIF orientation via createImageBitmap.
  const decoded = await decodeRadiographBytes(bytes, filename);
  const off = document.createElement('canvas');
  off.width = decoded.width;
  off.height = decoded.height;
  off.getContext('2d').putImageData(new ImageData(decoded.rgba, decoded.width, decoded.height), 0, 0);
  return { width: decoded.width, height: decoded.height, offscreen: off };
}

function renderPhotoCanvas() {
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(320, Math.round(rect.width || canvas.width || 760));
  const h = Math.max(240, Math.round(rect.height || canvas.height || 520));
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

  if (!photoState) {
    ctx.fillStyle = fg;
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
  drawLine(landmarks.pupilRight, landmarks.pupilLeft, '#38bdf8', true);
  drawLine(landmarks.facialMidTop, landmarks.facialMidBot, '#f59e0b', true);
  drawLine(landmarks.commissureRight, landmarks.commissureLeft, accent, false);
  drawLine(landmarks.tooth11Zenith, landmarks.tooth11Incisal, accent, false);
  drawLine(landmarks.tooth21Zenith, landmarks.tooth21Incisal, accent, false);

  for (const [id, pt] of Object.entries(landmarks)) {
    if (!pt) continue;
    const [px, py] = tr.toCanvas(pt.x, pt.y);
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fillStyle = id.startsWith('pupil') ? '#38bdf8' : id.startsWith('commissure') ? '#f59e0b' : accent;
    ctx.fill();
  }
}

function updateViewMode() {
  $('canvas').hidden = viewMode !== 'photo';
  $('reportView').hidden = viewMode !== 'report';
  if (viewMode === 'photo') renderPhotoCanvas();
  if (viewMode === 'report' && lastRun) renderSmileDesignReport($('reportView'), lastRun.result);
}

function clearPhotoResults() {
  lastRun = null;
  results.render({});
  $('outputSection').open = false;
  $('reportView').replaceChildren();
  if (viewMode === 'report') {
    viewMode = 'photo';
    toolbar.setActive(viewMode);
    updateViewMode();
  }
}

$('mmPerPx').addEventListener('input', clearPhotoResults);
$('mmPerPx').addEventListener('change', clearPhotoResults);
$('canvas').addEventListener('click', (e) => {
  if (!photoState || !lastTransform) return;
  const rect = $('canvas').getBoundingClientRect();
  const cx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * $('canvas').width;
  const cy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * $('canvas').height;
  const [ix, iy] = lastTransform.toSlice(cx, cy);
  if (ix < 0 || ix >= photoState.width || iy < 0 || iy >= photoState.height) return;

  const sel = $('activeLandmark');
  const id = sel.value || SMILE_LANDMARK_DEFS[0].id;
  clearPhotoResults();
  landmarks[id] = { x: Number(ix.toFixed(2)), y: Number(iy.toFixed(2)) };

  const curIdx = SMILE_LANDMARK_DEFS.findIndex((d) => d.id === id);
  const nextDef = SMILE_LANDMARK_DEFS[(curIdx + 1) % SMILE_LANDMARK_DEFS.length];
  populateLandmarkSelect();
  sel.value = nextDef.id;
  renderPhotoCanvas();
  status(`Placed ${id} at (${ix.toFixed(1)}, ${iy.toFixed(1)}) px.`);
});

async function loadPhotoFile(file, signal) {
  if (!file) return;
  const bytes = await readImageFileChecked(file);
  const sha256 = await sha256Hex(bytes);
  const decoded = await decodeColorPhoto(bytes, file.name);
  signal?.throwIfAborted();
  const example = examples.find(item => Boolean(item.automation?.parameters?.landmarksJson)
    && item.files[0].name === file.name
    && item.files[0].sha256 === sha256);
  photoState = {
    ...decoded,
    meta: { name: file.name, sha256, size: bytes.byteLength, width: decoded.width, height: decoded.height },
  };
  $('emptyState').hidden = true;
  landmarks = {};
  clearPhotoResults();

  if (isVerifiedSmilePhantom(photoState.meta)) {
    const phantom = generateSmileDesignPhantom();
    landmarks = structuredClone(phantom.landmarks);
    $('mmPerPx').value = String(VERIFIED_PHANTOM.mmPerPx);
    log.log('Verified synthetic frontal smile phantom detected (SHA-256 match); loaded 17 reference landmarks and 0.2 mm/px scale.');
  } else {
    $('mmPerPx').value = '';
    if (example) {
      landmarks = JSON.parse(example.automation.parameters.landmarksJson);
      photoState.meta.source = example.source;
      photoState.meta.attribution = example.description;
      photoState.meta.license = example.license;
      log.log('Guides estimated from the photograph. Check the lip corners and tooth boundaries.');
    }
  }

  populateLandmarkSelect();
  if (example) $('activeLandmark').value = 'commissureRight';
  $('runBtn').disabled = false;
  renderPhotoCanvas();
  status(`Loaded "${file.name}" (${decoded.width}×${decoded.height} px).`);
}

function runAnalysis(overrideOptions = null) {
  const rawScale = overrideOptions && overrideOptions.mmPerPx !== undefined
    ? overrideOptions.mmPerPx
    : $('mmPerPx').value;
  return executeValidatedSmileRun({
    hasPhoto: Boolean(photoState),
    rawScale,
    clearResults: clearPhotoResults,
    beginProgress: () => progress.begin('Computing smile proportions...'),
    onError: (err) => {
      progress.reset('Smile analysis failed');
      status(err instanceof Error ? err.message : String(err), true);
    },
    run: (mmPerPx) => {
      const result = computeSmileDesign(landmarks, { mmPerPx });
      if (photoState.meta.source) {
        result.warnings.push('The Wikimedia photograph has no physical scale. Its initial guides are visual estimates.');
      }
      lastRun = { result };

      renderPhotoCanvas();
      const ctx = $('canvas').getContext('2d');
      const imgData = ctx.getImageData(0, 0, $('canvas').width, $('canvas').height);
      const pngBytes = encodeRgbaToPng(imgData.data, $('canvas').width, $('canvas').height);

      const jsonText = buildSmileDesignReportJson(result, { photo: photoState.meta });
      const csvText = buildSmileDesignCsv(result);

      const files = {
        snapshot: {
          description: 'Smile Proportions Overlay (PNG)',
          file: new File([pngBytes], 'smile-design-overlay.png', { type: 'image/png' }),
        },
        provenance: {
          description: 'Smile Esthetics Report (JSON)',
          file: new File([jsonText], 'smile-design-report.json', { type: 'application/json' }),
        },
        metrics: {
          description: 'Smile Metrics Table (CSV)',
          file: new File([csvText], 'smile-design-metrics.csv', { type: 'text/csv' }),
        },
      };

      results.render(files);
      $('outputSection').open = true;
      renderSmileDesignReport($('reportView'), result);
      const msg = result.proportions.centralWhRatioPct !== null
        ? `Central W/H ${result.proportions.centralWhRatioPct}% · RED ${result.proportions.redLateralCentralPct ?? '—'}% · Cant ${result.cant.commissureCantDeg ?? '—'}°`
        : `Not measured · ${result.placedCount} landmarks placed`;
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

$('photoInput').addEventListener('change', async (e) => {
  try {
    await loadPhotoFile(e.target.files?.[0]);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('clearLandmarksBtn').addEventListener('click', () => {
  landmarks = {};
  clearPhotoResults();
  populateLandmarkSelect();
  renderPhotoCanvas();
  status('Cleared all smile landmarks.');
});

$('runBtn').addEventListener('click', () => {
  try { runAnalysis(); } catch { /* reported */ }
});

bindFileInputDrop($('photoInput'), (err) => status(err.message, true));

const exampleSelector = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      if (!files.length) throw new Error('Example bundle missing photograph.');
      await loadPhotoFile(files[0], signal);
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

populateLandmarkSelect();
renderPhotoCanvas();

registerAppAutomation({
  app: APP.id,
  operations: {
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
  },
});

window.addEventListener('pagehide', () => {
  exampleSelector.destroy?.();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
