// CBCT QA: SEDENTEXCT-style dental CBCT physics quality control (MTF, CNR, uniformity, 3D geometry).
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
  voxelToWorld,
  worldToVoxel,
} from '@neurodesk/dental-core';
import { loadCbctVolume, mountDentalWorkspace, runInWorker } from '@neurodesk/dental-core/workspace';
import {
  APP,
  DEFAULTS,
  validateQaOptions,
  verifiedProtocol,
} from './config.js';
import {
  buildCbctQaCsv,
  buildCbctQaReportJson,
  buildQaSliceOverlays,
  resolveLabelRects,
  validateQaProtocol,
} from './core/cbctQa.js';
import { renderCbctQaReport } from './display.js';
import workerUrl from './worker.js?worker&url';
import examples from '../examples.json';

let volState = null;
let activeProtocol = null;
let protocolSource = 'none'; // 'none' | 'verified' | 'custom' | 'click'
let activeAbort = null;
let runSeq = 0;

const FORM_FIELDS = [
  { key: 'binWidthMm', type: 'number' },
  { key: 'beadThresholdHu', type: 'number' },
];

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: '#controls',
    viewer: '#viewer',
    status: '#status',
    title: APP.title,
    subtitle: 'MTF · CNR · Uniformity · 3D Geometry',
    controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
  }),
  toolbar: createViewerToolbar({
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
  }),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  defaultView: 'qa',
  reportId: 'reportView',
  exampleControlId: 'exampleSlot',
  resultViewForStage: (stage) => (stage === 'snapshot' ? 'qa' : 'report'),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      if (!files.length) throw new Error('Example bundle missing phantom file.');
      await loadPhantomFiles(files, signal);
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
      if (ws.getRun()) renderCbctQaReport($('reportView'), ws.getRun().result);
    } else {
      mprViewer.render();
    }
  },
  onCancel: () => activeAbort?.abort(),
});

const { $ } = ws;

function updateProtocolReadout() {
  $('binWidthMm').closest('.nd-field').hidden = Boolean(activeProtocol && !activeProtocol.mtfRoi);
  $('beadThresholdHu').closest('.nd-field').hidden = Boolean(activeProtocol && !activeProtocol.beads);
  $('protocolReadout').textContent = activeProtocol
    ? `Active protocol: ${activeProtocol.name || 'Custom QA ROI'}`
    : 'Custom volume: click a uniform slice for noise QA or load an ROI protocol JSON.';
}

function updateRunButton() {
  $('runBtn').disabled = !volState || Boolean(activeAbort);
}

function drawMtfCurvePlot(ctx, mtf, x0, y0, w, h, colors) {
  ctx.save();
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(x0, y0, w, h);

  ctx.fillStyle = colors.fg;
  ctx.font = '12px Inter, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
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

  ctx.strokeStyle = colors.border;
  ctx.beginPath();
  ctx.moveTo(gx, gy);
  ctx.lineTo(gx, gy + ph);
  ctx.lineTo(gx + pw, gy + ph);
  ctx.stroke();

  const fMax = mtf.curve[mtf.curve.length - 1].freqLpMm || 1.5;
  const toX = (f) => gx + (f / fMax) * pw;
  const toY = (m) => gy + (1 - m) * ph;

  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = colors.muted;
  for (const lvl of [0.5, 0.1]) {
    ctx.beginPath();
    ctx.moveTo(gx, toY(lvl));
    ctx.lineTo(gx + pw, toY(lvl));
    ctx.stroke();
  }
  ctx.setLineDash([]);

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

  const ringAnchor = overlays.background
    ? tr.toCanvas(overlays.background.col, overlays.background.row)
    : overlays.uniformity
      ? tr.toCanvas(overlays.uniformity.center.col, overlays.uniformity.center.row)
      : [tr.ox + tr.drawW * 0.5, tr.oy + tr.drawH * 0.5];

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

    const [ucx, ucy, , ury] = drawUnifCircle(u.center, !u.onSlice);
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

const mprViewer = createMprCanvasViewer($('canvas'), {
  layout: 'single',
  windowWidth: 2400,
  windowCenter: 100,
  showCrosshairs: false,
  imageSmoothing: false,
  syncSlicesOnPick: false,
  minWidth: 300,
  minHeight: 260,
  getPanels: ({ volume, w, h }) => {
    if (!volume) return [];
    const showPlot = !activeProtocol || Boolean(activeProtocol.mtfRoi);
    const stacked = showPlot && w < 660;
    const imageW = !showPlot || stacked ? w : Math.floor(w * 0.52);
    const imageH = stacked ? Math.floor(h * 0.52) : h;
    const idx = Number($('sliceIndex').value) || 0;
    const zWorld = voxelToWorld(volume.affine, 0, 0, idx)[2];
    const panels = [{
      id: 'slice',
      plane: 'axial',
      sliceIndex: idx,
      rect: { x: 0, y: 0, w: imageW, h: imageH },
      pad: 24,
      title: `Axial slice ${idx + 1}/${volume.dims[2]} (Z = ${zWorld.toFixed(1)} mm)`,
      drawOverlay: (ctx, { slice, transform, rect }) => {
        if (activeProtocol && (ws.getRun() || protocolSource === 'click')) {
          drawQaRoiOverlays(ctx, volume, activeProtocol, ws.getRun()?.result || null, idx, slice, transform, rect.w, rect.h);
        }
      },
    }];
    if (showPlot) {
      const plotX = stacked ? 12 : imageW + 8;
      const plotY = stacked ? imageH : 12;
      panels.push({
        id: 'mtf',
        rect: { x: plotX, y: plotY, w: w - plotX - 12, h: h - plotY - 12 },
        drawCustom: (ctx, { rect, palette }) => {
          drawMtfCurvePlot(ctx, ws.getRun()?.result?.mtf, rect.x, rect.y, rect.w, rect.h, palette);
        },
      });
    }
    return panels;
  },
  onSliceChange: (slices) => {
    $('sliceIndex').value = String(slices.axial);
  },
  onPick: (hit) => {
    if (!volState || hit.id !== 'slice' || !hit.inBounds || !hit.worldMm) return;
    if (protocolSource !== 'none' && protocolSource !== 'click') return;
    const [wx, wy, wz] = hit.worldMm.map((v) => Number(v.toFixed(2)));
    activeProtocol = {
      name: `Single-slice Uniformity ROI (${wx}, ${wy}, ${wz} mm)`,
      uniformityRoi: { centerXy: [wx, wy], z: wz, centerRadiusMm: 6, rimOffsetMm: 20, rimRadiusMm: 5 },
    };
    protocolSource = 'click';
    updateProtocolReadout();
    ws.status(`Set uniformity ROI center at (${wx}, ${wy}, ${wz}) mm.`);
  },
});
ws.onDestroy(() => mprViewer.destroy());

async function loadPhantomFiles(files, signal = null) {
  const list = Array.from(files || []);
  if (!list.length) return;
  const loaded = await loadCbctVolume(list, {
    readImageFiles,
    signal,
    onStatus: (m) => ws.status(m),
  });
  signal?.throwIfAborted();
  runSeq += 1;
  activeAbort?.abort();
  volState = {
    vol: loaded.vol,
    meta: { name: loaded.meta.name, sha256: loaded.meta.sha256, size: loaded.meta.size },
  };
  ws.syncCommittedFiles('phantomInput', list);
  ws.setEmptyStateHidden(true);
  ws.clearRun({ resetView: false });

  activeProtocol = verifiedProtocol(volState.meta);
  protocolSource = activeProtocol ? 'verified' : 'none';
  if (activeProtocol) ws.logLine(`Verified ${activeProtocol.name} by SHA-256.`);

  const slider = $('sliceIndex');
  slider.max = String(Math.max(0, loaded.vol.dims[2] - 1));
  const center = activeProtocol?.backgroundRoi?.center;
  const initialSlice = center
    ? Math.round(worldToVoxel(loaded.vol.invAffine, ...center)[2])
    : Math.floor(loaded.vol.dims[2] / 2);
  slider.value = String(initialSlice);

  updateProtocolReadout();
  updateRunButton();
  mprViewer.setVolume(loaded.vol, { notify: false, slices: { axial: initialSlice } });
  for (const w of loaded.vol.warnings || []) {
    ws.logLine(w, 'warn');
  }
  const warnSuffix = loaded.vol.warnings?.length ? ` · ${loaded.vol.warnings[0]}` : '';
  ws.status(`Loaded CBCT volume "${loaded.meta.name}" (${loaded.vol.dims.join('×')} vox).${warnSuffix}`);
}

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
  activeAbort?.abort();
  ws.clearRun({ resetView: false });
  updateProtocolReadout();
  mprViewer.render();
  ws.status(`Loaded QA ROI protocol "${activeProtocol.name || file.name}".`);
}

function readOptionsFromUi() {
  return validateQaOptions(ws.readFormValues(FORM_FIELDS));
}

async function runQa(overrideOptions = null, signal = null) {
  if (!volState) throw new Error('Load a 3D CBCT QA phantom volume first.');
  const opts = overrideOptions ? validateQaOptions(overrideOptions) : readOptionsFromUi();
  const snapRunSeq = ++runSeq;
  const snapVol = { vol: volState.vol, meta: { ...volState.meta } };
  const snapProtocol = activeProtocol ? structuredClone(activeProtocol) : null;

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onParentAbort, { once: true });
  activeAbort = controller;
  updateRunButton();
  ws.progress.begin('Running CBCT physics QA suite...');

  try {
    const result = await runInWorker(
      workerUrl,
      { vol: snapVol.vol, protocol: snapProtocol, options: opts },
      {
        signal: controller.signal,
        includeId: false,
        errorLabel: 'Worker error during CBCT QA',
        onProgress: (pct, message) => ws.progress.setProgress(pct > 1 ? pct / 100 : pct, message),
      },
    );
    if (snapRunSeq !== runSeq || controller.signal.aborted) {
      ws.progress.reset('QA superseded');
      return null;
    }
    ws.setRun({ result });
    mprViewer.render();
    const pngBytes = canvasToPngBytes($('canvas'));

    const jsonText = buildCbctQaReportJson(result, { phantom: snapVol.meta });
    const csvText = buildCbctQaCsv(result);

    const { files } = buildDentalOutputs([
      {
        role: 'snapshot',
        description: result.mtf ? 'QA Slice & Presampled MTF Plot (PNG)' : 'QA Slice (PNG)',
        filename: result.mtf ? 'cbct-qa-mtf-snapshot.png' : 'cbct-qa-slice.png',
        kind: 'png',
        content: pngBytes,
      },
      { role: 'provenance', description: 'CBCT Physics QA Report (JSON)', filename: 'cbct-qa-report.json', kind: 'json', content: jsonText },
      { role: 'metrics', description: 'CBCT Physics QA Metrics (CSV)', filename: 'cbct-qa-metrics.csv', kind: 'csv', content: csvText },
    ]);

    const msg = result.mtf?.mtf50LpMm
      ? `QA complete · MTF50 ${result.mtf.mtf50LpMm} lp/mm · R² ${result.contrast?.linearity?.rSquared ?? '—'} · Max geom err ${result.geometry?.maxAbsErrorMm ?? '—'} mm`
      : result.uniformity
        ? `QA complete · ${result.contrast ? `${result.contrast.inserts.length} inserts · ` : ''}Noise SD ${result.uniformity.noiseSdHu} ${result.intensityUnit}`
        : result.protocolName ? 'QA complete' : 'QA complete · No phantom ROI protocol supplied';

    const pub = ws.publishRun(
      { result },
      {
        files,
        provenance: JSON.parse(jsonText),
        renderReport: (el) => renderCbctQaReport(el, result),
        statusMessage: msg,
      },
    );
    return { result, ...pub };
  } catch (err) {
    if (err?.name === 'AbortError') {
      ws.progress.reset('QA cancelled');
      ws.status('QA cancelled');
      return null;
    }
    ws.progress.reset('QA failed');
    ws.status(err instanceof Error ? err.message : String(err), true);
    throw err;
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
    if (activeAbort === controller) activeAbort = null;
    updateRunButton();
  }
}

ws.bindFileInput('phantomInput', (files) => loadPhantomFiles(files), { useInputDrop: true, cancelExample: false });
ws.bindFileInput('protocolInput', (files) => loadProtocolFile(files[0]), { useInputDrop: true, cancelExample: false });

$('sliceIndex').addEventListener('input', () => {
  mprViewer.setSlice('axial', Number($('sliceIndex').value) || 0);
});
$('runBtn').addEventListener('click', () => {
  runQa().catch(() => {});
});

updateProtocolReadout();
updateRunButton();
mprViewer.render();

ws.registerAutomation(
  {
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
      ws.applyFormValues(FORM_FIELDS, opts);
      const out = await runQa(opts, signal);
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
