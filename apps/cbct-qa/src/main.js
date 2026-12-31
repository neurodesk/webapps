// CBCT QA: SEDENTEXCT-style dental CBCT physics quality control (MTF, CNR, uniformity, 3D geometry).
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  bindFileInputDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
  ProgressManager,
} from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { imageFiles, registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { readImageFiles, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import {
  assertNiftiFileSize,
  assertTotalInputSize,
  computeSliceTransform,
  decodeNiftiVolume,
  encodeRgbaToPng,
  extractOrthoSlice,
  selectSingleConvertedVolume,
  sha256Hex,
  sliceToRgba,
  voxelToWorld,
  worldToVoxel,
} from '@neurodesk/dental-core';
import {
  APP,
  DEFAULTS,
  verifiedProtocol,
  validateQaOptions,
} from './config.js';
import {
  buildCbctQaCsv,
  buildCbctQaReportJson,
  buildQaSliceOverlays,
  resolveLabelRects,
  validateQaProtocol,
} from './core/cbctQa.js';
import { renderCbctQaReport } from './display.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'MTF · CNR · Uniformity · 3D Geometry',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

let viewMode = 'qa';
const toolbar = createViewerToolbar({
  views: [
    { active: true, id: 'qa', label: 'Slice & MTF' },
    { id: 'report', label: 'QA Report' },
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
    viewMode = stage === 'snapshot' ? 'qa' : 'report';
    toolbar.setActive(viewMode);
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let volState = null;
let activeProtocol = null;
let protocolSource = 'none'; // 'none' | 'verified' | 'custom' | 'click'
let lastRun = null;
let activeWorker = null;
let activeWorkerCancel = null;
let runSeq = 0;
let lastSliceTransform = null;
let lastSliceInfo = null;

function status(message, error = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function updateProtocolReadout() {
  $('binWidthMm').closest('.nd-field').hidden = Boolean(activeProtocol && !activeProtocol.mtfRoi);
  $('beadThresholdHu').closest('.nd-field').hidden = Boolean(activeProtocol && !activeProtocol.beads);
  $('protocolReadout').textContent = activeProtocol
    ? `Active protocol: ${activeProtocol.name || 'Custom QA ROI'}`
    : 'Custom volume: click a uniform slice for noise QA or load an ROI protocol JSON.';
}

function updateRunButton() {
  $('runBtn').disabled = !volState || Boolean(activeWorker);
}

function drawMtfCurvePlot(ctx, mtf, x0, y0, w, h, colors) {
  ctx.save();
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(x0, y0, w, h);

  ctx.fillStyle = colors.fg;
  ctx.font = '12px Inter, sans-serif';
  ctx.textAlign = 'left';
  const title = 'Presampled MTF (Samei 1998)';
  ctx.fillText(title, x0 + 10, y0 + 18);
  if (!mtf?.curve?.length) {
    ctx.fillStyle = colors.muted;
    ctx.textAlign = 'center';
    ctx.fillText('The curve requires an MTF edge ROI.', x0 + w / 2, y0 + h / 2);
    ctx.restore();
    return;
  }

  const values = `MTF50: ${mtf.mtf50LpMm ?? '—'} · MTF10: ${mtf.mtf10LpMm ?? '—'} lp/mm`;
  const splitHeader = ctx.measureText(title).width + ctx.measureText(values).width + 32 > w;
  const padL = 40;
  const padR = 14;
  const padT = splitHeader ? 48 : 30;
  const padB = 30;
  const pw = Math.max(40, w - padL - padR);
  const ph = Math.max(40, h - padT - padB);
  const gx = x0 + padL;
  const gy = y0 + padT;

  // Grid & MTF50/MTF10 guides
  ctx.strokeStyle = colors.border;
  ctx.beginPath();
  ctx.moveTo(gx, gy);
  ctx.lineTo(gx, gy + ph);
  ctx.lineTo(gx + pw, gy + ph);
  ctx.stroke();

  const fMax = mtf.curve[mtf.curve.length - 1].freqLpMm || 1.5;
  const toX = (f) => gx + (f / fMax) * pw;
  const toY = (m) => gy + (1 - m) * ph;

  // 50% and 10% dashed reference lines
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = colors.muted;
  for (const lvl of [0.5, 0.1]) {
    ctx.beginPath();
    ctx.moveTo(gx, toY(lvl));
    ctx.lineTo(gx + pw, toY(lvl));
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // MTF curve
  ctx.strokeStyle = colors.accent;
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  for (let i = 0; i < mtf.curve.length; i++) {
    const px = toX(mtf.curve[i].freqLpMm);
    const py = toY(mtf.curve[i].mtf);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();

  // Labels
  ctx.fillStyle = colors.fg;
  ctx.font = '11px Inter, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('1.0', gx - 5, toY(1) + 4);
  ctx.fillText('0.5', gx - 5, toY(0.5) + 4);
  ctx.fillText('0.1', gx - 5, toY(0.1) + 4);
  ctx.fillText('0.0', gx - 5, toY(0) + 4);

  ctx.textAlign = 'center';
  ctx.fillText('Spatial frequency (lp/mm)', gx + pw / 2, y0 + h - 8);
  ctx.textAlign = splitHeader ? 'left' : 'right';
  ctx.fillText(values, splitHeader ? x0 + 10 : x0 + w - 10, y0 + (splitHeader ? 35 : 18));
  ctx.restore();
}

function renderQaCanvas() {
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(300, Math.round(rect.width || canvas.width || 760));
  const h = Math.max(260, Math.round(rect.height || canvas.height || 520));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  const cs = getComputedStyle(document.documentElement);
  const colors = {
    bg: cs.getPropertyValue('--nd-color-viewer-bg').trim() || '#11161d',
    fg: cs.getPropertyValue('--nd-color-text').trim() || '#e5e7eb',
    muted: cs.getPropertyValue('--nd-color-text-muted').trim() || '#9ca3af',
    border: cs.getPropertyValue('--nd-color-border').trim() || '#334155',
    accent: cs.getPropertyValue('--nd-color-primary').trim() || '#16a34a',
  };

  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, w, h);

  if (!volState) return;

  // Leave the graph room for its labels on narrow screens and in the saved PNG.
  const showPlot = !activeProtocol || Boolean(activeProtocol.mtfRoi);
  const stacked = showPlot && w < 660;
  const imageW = !showPlot || stacked ? w : Math.floor(w * 0.52);
  const imageH = stacked ? Math.floor(h * 0.52) : h;
  const idx = Number($('sliceIndex').value) || 0;
  const slice = extractOrthoSlice(volState.vol, 'axial', idx);
  const rgba = sliceToRgba(slice.data, slice.width, slice.height, {
    windowWidth: 2400,
    windowCenter: 100,
  });

  const off = document.createElement('canvas');
  off.width = slice.width;
  off.height = slice.height;
  off.getContext('2d').putImageData(new ImageData(rgba, slice.width, slice.height), 0, 0);

  const tr = computeSliceTransform(imageW, imageH, slice.width, slice.height, {
    spacingX: slice.spacingX,
    spacingY: slice.spacingY,
    pad: 24,
  });
  lastSliceTransform = tr;
  lastSliceInfo = { idx, slice };
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, tr.ox, tr.oy, tr.drawW, tr.drawH);

  const zWorld = voxelToWorld(volState.vol.affine, 0, 0, idx)[2];
  ctx.fillStyle = colors.fg;
  ctx.font = '12px Inter, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`Axial slice ${idx + 1}/${volState.vol.dims[2]} (Z = ${zWorld.toFixed(1)} mm)`, 12, 18);

  if (activeProtocol && (lastRun || protocolSource === 'click')) {
    drawQaRoiOverlays(ctx, volState.vol, activeProtocol, lastRun?.result || null, idx, slice, tr, imageW, imageH);
  }

  if (!showPlot) return;
  const plotX = stacked ? 12 : imageW + 8;
  const plotY = stacked ? imageH : 12;
  drawMtfCurvePlot(ctx, lastRun?.result?.mtf, plotX, plotY, w - plotX - 12, h - plotY - 12, colors);
}

function drawQaRoiOverlays(ctx, vol, protocol, result, sliceIdx, slice, tr, panelW, panelH) {
  const overlays = buildQaSliceOverlays(vol, protocol, result, sliceIdx, slice.height);
  if (!overlays) return;

  const scaleX = tr.drawW / Math.max(1, slice.width);
  const scaleY = tr.drawH / Math.max(1, slice.height);
  const toRx = (rSlice) => Math.max(3, rSlice * scaleX);
  const toRy = (rSlice) => Math.max(3, rSlice * scaleY);
  const labelBoxes = [];

  ctx.save();
  ctx.font = '600 11px Inter, sans-serif';
  const boxH = 18;
  const padX = 5;

  const pushLabel = (text, anchorX, anchorY, x, y, color) => {
    const w = Math.ceil(ctx.measureText(text).width) + padX * 2;
    labelBoxes.push({ text, anchorX, anchorY, x, y, w, h: boxH, color });
  };

  // Determine ring center so insert labels fan cleanly outward without colliding
  const ringAnchor = overlays.background
    ? tr.toCanvas(overlays.background.col, overlays.background.row)
    : overlays.uniformity
      ? tr.toCanvas(overlays.uniformity.center.col, overlays.uniformity.center.row)
      : [tr.ox + tr.drawW * 0.5, tr.oy + tr.drawH * 0.5];

  // 1. MTF edge ROI box (if protocol defines one)
  if (overlays.mtfRoi) {
    const m = overlays.mtfRoi;
    const [x0, y0] = tr.toCanvas(m.minCol, m.minRow);
    const [x1, y1] = tr.toCanvas(m.maxCol, m.maxRow);
    ctx.strokeStyle = '#c084fc';
    ctx.lineWidth = m.onSlice ? 2 : 1.3;
    ctx.setLineDash(m.onSlice ? [] : [5, 4]);
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.setLineDash([]);
    pushLabel('MTF ROI', x0, y0, x0, y0 - boxH - 4, '#c084fc');
  }

  // 2. Uniformity center + 4 peripheral rim ROI circles
  if (overlays.uniformity) {
    const u = overlays.uniformity;
    const drawUnifCircle = (item, dashed) => {
      const [cx, cy] = tr.toCanvas(item.col, item.row);
      const rx = toRx(item.rxSlice);
      const ry = toRy(item.rySlice);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      if (!dashed) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
        ctx.fill();
      }
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = dashed ? 1.5 : 2;
      ctx.setLineDash(dashed ? [5, 3] : []);
      ctx.stroke();
      ctx.setLineDash([]);
      return [cx, cy, rx, ry];
    };

    const [ucx, ucy, urx, ury] = drawUnifCircle(u.center, !u.onSlice);
    const unifTag = u.onSlice
      ? (u.noiseSdHu !== null ? `Unif C · SD ${u.noiseSdHu}` : 'Unif C')
      : `Unif (z=${u.zMm})`;
    const unifW = Math.ceil(ctx.measureText(unifTag).width) + padX * 2;
    pushLabel(unifTag, ucx, ucy, ucx - unifW * 0.5, ucy + ury + 6, '#f59e0b');

    for (const rim of u.rims) {
      const [rcx, rcy, rrx, rry] = drawUnifCircle(rim, !u.onSlice);
      if (u.onSlice) {
        const rimText = rim.meanHu !== null ? `${rim.label} (${rim.meanHu})` : rim.label;
        const rw = Math.ceil(ctx.measureText(rimText).width) + padX * 2;
        const dx = rcx - ucx;
        const dy = rcy - ucy;
        const lx = Math.abs(dx) > Math.abs(dy)
          ? (dx > 0 ? rcx + rrx + 6 : rcx - rrx - rw - 6)
          : rcx - rw * 0.5;
        const ly = Math.abs(dy) >= Math.abs(dx)
          ? (dy > 0 ? rcy + rry + 6 : rcy - rry - boxH - 6)
          : rcy - boxH * 0.5;
        pushLabel(rimText, rcx, rcy, lx, ly, '#f59e0b');
      }
    }
  }

  // 3. Background ROI circle (drawn only on the contrast module slice)
  if (overlays.background?.onSlice) {
    const bg = overlays.background;
    const [bx, by] = tr.toCanvas(bg.col, bg.row);
    const rx = toRx(bg.rxSlice);
    const ry = toRy(bg.rySlice);
    ctx.beginPath();
    ctx.ellipse(bx, by, rx, ry, 0, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
    ctx.fill();
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.stroke();
    const bgText = bg.meanHu !== null ? `BG (${bg.meanHu})` : 'BG';
    const bgW = Math.ceil(ctx.measureText(bgText).width) + padX * 2;
    pushLabel(bgText, bx, by, bx - bgW * 0.5, by - ry - boxH - 6, '#38bdf8');
  }

  // 4. Material insert ROI circles (outer + inner sampling ring) with radial outward labels (on-slice only)
  const onSliceInserts = overlays.inserts.filter((ins) => ins.onSlice);
  for (const ins of onSliceInserts) {
    const [cx, cy] = tr.toCanvas(ins.col, ins.row);
    const rx = toRx(ins.rxSlice);
    const ry = toRy(ins.rySlice);
    const irx = toRx(ins.innerRxSlice);
    const iry = toRy(ins.innerRySlice);

    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(34, 197, 94, 0.7)';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([3, 3]);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    ctx.ellipse(cx, cy, irx, iry, 0, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(34, 197, 94, 0.18)';
    ctx.fill();
    ctx.strokeStyle = '#22c55e';
    ctx.lineWidth = 2;
    ctx.stroke();

    const text = ins.cnr !== null ? `${ins.name} · CNR ${ins.cnr}` : ins.name;
    const tw = Math.ceil(ctx.measureText(text).width) + padX * 2;
    const dx = cx - ringAnchor[0];
    const dy = cy - ringAnchor[1];
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const outX = cx + ux * (rx + 10);
    const outY = cy + uy * (ry + 10);
    const lx = ux < -0.35 ? outX - tw : ux > 0.35 ? outX : outX - tw * 0.5;
    const ly = uy < -0.35 ? outY - boxH : uy > 0.35 ? outY : outY - boxH * 0.5;
    pushLabel(text, cx, cy, lx, ly, '#4ade80');
  }

  // 5. 3D geometry beads (if present)
  for (const bead of overlays.beads) {
    const [bx, by] = tr.toCanvas(bead.col, bead.row);
    ctx.strokeStyle = '#facc15';
    ctx.lineWidth = bead.onSlice ? 2 : 1.2;
    ctx.beginPath();
    ctx.moveTo(bx - 5, by);
    ctx.lineTo(bx + 5, by);
    ctx.moveTo(bx, by - 5);
    ctx.lineTo(bx, by + 5);
    ctx.stroke();
    if (bead.onSlice) {
      pushLabel(bead.label, bx, by, bx + 7, by - boxH * 0.5, '#facc15');
    }
  }

  // Resolve any remaining label box overlaps and draw crisp leader lines + pills
  const resolved = resolveLabelRects(labelBoxes, {
    minX: 8,
    minY: 26,
    maxX: panelW - 8,
    maxY: panelH - 34,
  });
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const box of resolved) {
    const nearX = Math.max(box.x, Math.min(box.x + box.w, box.anchorX));
    const nearY = Math.max(box.y, Math.min(box.y + box.h, box.anchorY));
    ctx.strokeStyle = box.color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(box.anchorX, box.anchorY);
    ctx.lineTo(nearX, nearY);
    ctx.stroke();

    ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    ctx.fillRect(box.x, box.y, box.w, box.h);
    ctx.strokeStyle = box.color;
    ctx.lineWidth = 1;
    ctx.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.h - 1);
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(box.text, box.x + padX, box.y + box.h * 0.5);
  }

  // Compact bottom legend strip inside the slice pane
  const legendParts = [];
  if (onSliceInserts.length) legendParts.push(`Inserts (${onSliceInserts.length})`);
  if (overlays.background?.onSlice) legendParts.push('BG');
  if (overlays.uniformity) {
    const u = overlays.uniformity;
    const uMetric = u.noiseSdHu !== null
      ? `Uniformity SD ${u.noiseSdHu} · Cup ${u.cuppingHu ?? '—'}`
      : `Uniformity (z=${u.zMm} mm)`;
    legendParts.push(uMetric);
  }
  if (legendParts.length) {
    const legendText = legendParts.join('  ·  ');
    const lw = Math.max(40, Math.min(panelW - 20, Math.ceil(ctx.measureText(legendText).width) + 14));
    const ly = panelH - 26;
    ctx.save();
    ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    ctx.fillRect(10, ly, lw, 20);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
    ctx.strokeRect(10.5, ly + 0.5, lw - 1, 19);
    ctx.beginPath();
    ctx.rect(12, ly, Math.max(1, lw - 4), 20);
    ctx.clip();
    ctx.fillStyle = '#e2e8f0';
    ctx.fillText(legendText, 17, ly + 10, Math.max(1, lw - 14));
    ctx.restore();
  }
  ctx.restore();
}

function updateViewMode() {
  $('canvas').hidden = viewMode !== 'qa';
  $('reportView').hidden = viewMode !== 'report';
  if (viewMode === 'qa') renderQaCanvas();
  if (viewMode === 'report' && lastRun) renderCbctQaReport($('reportView'), lastRun.result);
}

$('canvas').addEventListener('click', (e) => {
  if (!volState || (protocolSource !== 'none' && protocolSource !== 'click') || !lastSliceTransform || !lastSliceInfo) return;
  const rect = $('canvas').getBoundingClientRect();
  const cx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * $('canvas').width;
  const cy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * $('canvas').height;
  const [col, row] = lastSliceTransform.toSlice(cx, cy);
  const { idx, slice } = lastSliceInfo;
  if (col < 0 || col > slice.width - 1 || row < 0 || row > slice.height - 1) return;
  const pt = voxelToWorld(volState.vol.affine, col, slice.height - 1 - row, idx);
  const wx = Number(pt[0].toFixed(2));
  const wy = Number(pt[1].toFixed(2));
  const wz = Number(pt[2].toFixed(2));
  activeProtocol = {
    name: `Single-slice Uniformity ROI (${wx}, ${wy}, ${wz} mm)`,
    uniformityRoi: { centerXy: [wx, wy], z: wz, centerRadiusMm: 6, rimOffsetMm: 20, rimRadiusMm: 5 },
  };
  protocolSource = 'click';
  updateProtocolReadout();
  status(`Set uniformity ROI center at (${wx}, ${wy}, ${wz}) mm.`);
});

async function loadPhantomFiles(files, signal = null) {
  const list = Array.from(files || []);
  if (!list.length) return;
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
    const selected = await selectSingleConvertedVolume(out);
    const nii = selected.file;
    seriesWarning = selected.warning;
    assertNiftiFileSize(nii);
    bytes = new Uint8Array(await nii.arrayBuffer());
    name = nii.name;
  }

  const sha256 = await sha256Hex(bytes);
  const vol = await decodeNiftiVolume(bytes, { signal });
  if (seriesWarning) {
    vol.warnings = [seriesWarning, ...(vol.warnings || [])];
  }
  signal?.throwIfAborted();
  runSeq += 1;
  activeWorkerCancel?.();
  volState = { vol, meta: { name, sha256, size: bytes.byteLength } };
  $('emptyState').hidden = true;
  lastRun = null;
  results.render({});
  $('reportView').replaceChildren();
  if (viewMode === 'report') {
    viewMode = 'qa';
    toolbar.setActive(viewMode);
    updateViewMode();
  }

  activeProtocol = verifiedProtocol(volState.meta);
  protocolSource = activeProtocol ? 'verified' : 'none';
  if (activeProtocol) log.log(`Verified ${activeProtocol.name} by SHA-256.`);

  const slider = $('sliceIndex');
  slider.max = String(Math.max(0, vol.dims[2] - 1));
  const center = activeProtocol?.backgroundRoi?.center;
  const initialSlice = center ? Math.round(worldToVoxel(vol.invAffine, ...center)[2]) : Math.floor(vol.dims[2] / 2);
  slider.value = String(initialSlice);

  updateProtocolReadout();
  updateRunButton();
  renderQaCanvas();
  for (const w of vol.warnings || []) {
    log.log(w, 'warn');
  }
  const warnSuffix = vol.warnings?.length ? ` · ${vol.warnings[0]}` : '';
  status(`Loaded CBCT volume "${name}" (${vol.dims.join('×')} vox).${warnSuffix}`);
}

function readOptionsFromUi() {
  return validateQaOptions({
    binWidthMm: Number($('binWidthMm').value),
    beadThresholdHu: Number($('beadThresholdHu').value),
  });
}

function runWorkerQa(vol, protocol, options, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Operation cancelled');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    activeWorker = worker;
    updateRunButton();

    const cleanup = () => {
      signal?.removeEventListener('abort', onCancel);
      if (activeWorker === worker) {
        activeWorker = null;
        activeWorkerCancel = null;
      }
      worker.terminate();
      updateRunButton();
    };

    const onCancel = () => {
      cleanup();
      const err = new Error('Operation cancelled');
      err.name = 'AbortError';
      reject(err);
    };
    activeWorkerCancel = onCancel;
    signal?.addEventListener('abort', onCancel, { once: true });
    progress.begin('Running CBCT physics QA suite...');

    worker.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === 'progress') {
        progress.setProgress(msg.pct, msg.message);
      } else if (msg.type === 'done') {
        cleanup();
        resolve(msg.result);
      } else if (msg.type === 'error') {
        cleanup();
        reject(new Error(msg.message || 'CBCT QA failed'));
      }
    };
    worker.onerror = (err) => {
      cleanup();
      reject(new Error(err.message || 'Worker error during CBCT QA'));
    };

    worker.postMessage({ vol, protocol, options });
  });
}

async function runQa(overrideOptions = null, signal = null) {
  if (!volState) throw new Error('Load a 3D CBCT QA phantom volume first.');
  const opts = overrideOptions ? validateQaOptions(overrideOptions) : readOptionsFromUi();
  const snapRunSeq = ++runSeq;
  const snapVol = { vol: volState.vol, meta: { ...volState.meta } };
  const snapProtocol = activeProtocol ? structuredClone(activeProtocol) : null;

  try {
    const result = await runWorkerQa(snapVol.vol, snapProtocol, opts, signal);
    if (snapRunSeq !== runSeq || signal?.aborted) {
      progress.reset('QA superseded');
      return null;
    }
    lastRun = { result };

    renderQaCanvas();
    const ctx = $('canvas').getContext('2d');
    const imgData = ctx.getImageData(0, 0, $('canvas').width, $('canvas').height);
    const pngBytes = encodeRgbaToPng(imgData.data, $('canvas').width, $('canvas').height);

    const jsonText = buildCbctQaReportJson(result, { phantom: snapVol.meta });
    const csvText = buildCbctQaCsv(result);

    const files = {
      snapshot: {
        description: result.mtf ? 'QA Slice & Presampled MTF Plot (PNG)' : 'QA Slice (PNG)',
        file: new File([pngBytes], result.mtf ? 'cbct-qa-mtf-snapshot.png' : 'cbct-qa-slice.png', { type: 'image/png' }),
      },
      provenance: {
        description: 'CBCT Physics QA Report (JSON)',
        file: new File([jsonText], 'cbct-qa-report.json', { type: 'application/json' }),
      },
      metrics: {
        description: 'CBCT Physics QA Metrics (CSV)',
        file: new File([csvText], 'cbct-qa-metrics.csv', { type: 'text/csv' }),
      },
    };

    results.render(files);
    $('outputSection').open = true;
    renderCbctQaReport($('reportView'), result);
    const msg = result.mtf?.mtf50LpMm
      ? `QA complete · MTF50 ${result.mtf.mtf50LpMm} lp/mm · R² ${result.contrast?.linearity?.rSquared ?? '—'} · Max geom err ${result.geometry?.maxAbsErrorMm ?? '—'} mm`
      : result.uniformity
        ? `QA complete · ${result.contrast ? result.contrast.inserts.length + ' inserts · ' : ''}Noise SD ${result.uniformity.noiseSdHu} ${result.intensityUnit}`
        : result.protocolName ? 'QA complete' : 'QA complete · No phantom ROI protocol supplied';
    progress.end(msg);
    status(msg);
    return {
      result,
      artifacts: Object.entries(files).map(([role, { file }]) => ({ role, file })),
      provenance: JSON.parse(jsonText),
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      progress.reset('QA cancelled');
      status('QA cancelled');
      return null;
    }
    progress.reset('QA failed');
    status(err instanceof Error ? err.message : String(err), true);
    throw err;
  }
}

$('phantomInput').addEventListener('change', async (e) => {
  try {
    await loadPhantomFiles(e.target.files);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

async function loadProtocolFile(file) {
  if (!file) return;
  const text = await file.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ROI protocol file "${file.name}".`);
  }
  activeProtocol = validateQaProtocol(parsed);
  protocolSource = 'custom';
  runSeq += 1;
  activeWorkerCancel?.();
  lastRun = null;
  results.render({});
  $('reportView').replaceChildren();
  $('outputSection').open = false;
  if (viewMode === 'report') {
    viewMode = 'qa';
    toolbar.setActive(viewMode);
    updateViewMode();
  }
  updateProtocolReadout();
  renderQaCanvas();
  status(`Loaded QA ROI protocol "${activeProtocol.name || file.name}".`);
}

$('protocolInput').addEventListener('change', async (e) => {
  try {
    await loadProtocolFile(e.target.files?.[0]);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('sliceIndex').addEventListener('input', () => renderQaCanvas());

$('runBtn').addEventListener('click', () => {
  runQa().catch(() => {});
});

bindFileInputDrop($('phantomInput'), (err) => status(err.message, true));
bindFileInputDrop($('protocolInput'), (err) => status(err.message, true));

const exampleSelector = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      if (!files.length) throw new Error('Example bundle missing phantom file.');
      await loadPhantomFiles(files, signal);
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
  activeWorkerCancel?.();
};

updateProtocolReadout();
updateRunButton();
const canvasResize = new ResizeObserver(([{ contentRect }]) => {
  if (contentRect.width && contentRect.height) renderQaCanvas();
});
canvasResize.observe($('canvas'));

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    analyze: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      await loadPhantomFiles(imageFiles(inputs, inputDetails, { image: 'phantom' }), signal);
      if (parameters.protocolJson) {
        activeProtocol = validateQaProtocol(JSON.parse(parameters.protocolJson));
        protocolSource = 'custom';
        updateProtocolReadout();
      }
      const opts = validateQaOptions({
        binWidthMm: parameters.binWidthMm ?? DEFAULTS.binWidthMm,
        beadThresholdHu: parameters.beadThresholdHu ?? DEFAULTS.beadThresholdHu,
      });
      $('binWidthMm').value = String(opts.binWidthMm);
      $('beadThresholdHu').value = String(opts.beadThresholdHu);
      const out = await runQa(opts, signal);
      if (!out) return { artifacts: [], provenance: { cancelled: true } };
      return { artifacts: out.artifacts, provenance: out.provenance };
    },
  },
});

window.addEventListener('pagehide', () => {
  canvasResize.disconnect();
  exampleSelector.destroy?.();
  activeWorker?.terminate();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
