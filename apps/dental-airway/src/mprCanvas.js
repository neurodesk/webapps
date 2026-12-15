// Interactive 2x2 Canvas 2D MPR viewer (Axial, Sagittal, Coronal + Axial Area-Profile sparkline)
// and deterministic frozen-snapshot PNG renderer for Airway & Sinus Volumetry.
import {
  extractOrthoSlice,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import {
  canvasToPngBytes,
  computeSliceTransform,
  resolveThemeCanvasColors,
  sliceToRgba,
} from "@neurodesk/dental-core/mprViewer";
import { extractOrthoMaskSlice } from "./core/airwaySinus.js";

const MASK_COLOR_AIRWAY = [45, 212, 191, 120];
const MASK_COLOR_SINUS = [56, 189, 248, 115];
const GRAFT_COLOR = [245, 158, 11, 175];

function applyDualMaskTint(rgba, maskSlice, graftSlice, baseColor, graftColor) {
  if (!graftSlice) return rgba;
  const alpha = graftColor[3] / 255;
  const invAlpha = 1 - alpha;
  const n = graftSlice.length;
  for (let i = 0; i < n; i++) {
    if (!graftSlice[i]) continue;
    const o = i * 4;
    // Blend amber virtual graft highlight over the grayscale/sinus base pixel
    rgba[o] = Math.round(rgba[o] * invAlpha + graftColor[0] * alpha);
    rgba[o + 1] = Math.round(rgba[o + 1] * invAlpha + graftColor[1] * alpha);
    rgba[o + 2] = Math.round(rgba[o + 2] * invAlpha + graftColor[2] * alpha);
  }
  return rgba;
}

function drawOrthoPanel(ctx, {
  vol,
  mask,
  graftMask,
  plane,
  sliceIndex,
  rect,
  windowWidth,
  windowCenter,
  zoom,
  panX,
  panY,
  showMask,
  mode,
  colors,
  slices,
  seedVox,
  analysis,
  zMinMm,
  zMaxMm,
}) {
  const { x, y, w, h } = rect;
  const slice = extractOrthoSlice(vol, plane, sliceIndex);
  const maskSlice = showMask && mask && mask.length > 0
    ? extractOrthoMaskSlice(mask, vol.dims, plane, slice.index)
    : null;
  const graftSlice = showMask && graftMask && graftMask.length > 0
    ? extractOrthoMaskSlice(graftMask, vol.dims, plane, slice.index)
    : null;

  const baseMaskColor = mode === "sinus" ? MASK_COLOR_SINUS : MASK_COLOR_AIRWAY;
  const rgba = sliceToRgba(slice.data, slice.width, slice.height, {
    windowWidth,
    windowCenter,
    maskData: maskSlice,
    maskColor: baseMaskColor,
  });
  if (graftSlice) {
    applyDualMaskTint(rgba, maskSlice, graftSlice, baseMaskColor, GRAFT_COLOR);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  ctx.fillStyle = colors.bg;
  ctx.fillRect(x, y, w, h);

  const transform = computeSliceTransform(w, h, slice.width, slice.height, {
    spacingX: slice.spacingX,
    spacingY: slice.spacingY,
    zoom,
    panX,
    panY,
    pad: 26,
  });

  const tmp = document.createElement("canvas");
  tmp.width = slice.width;
  tmp.height = slice.height;
  const tctx = tmp.getContext("2d");
  const imgData = tctx.createImageData(slice.width, slice.height);
  imgData.data.set(rgba);
  tctx.putImageData(imgData, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(tmp, x + transform.ox, y + transform.oy, transform.drawW, transform.drawH);

  const toCanvas = (col, row) => [
    x + transform.ox + (col + 0.5) * transform.scaleX,
    y + transform.oy + (row + 0.5) * transform.scaleY,
  ];
  const toSlice = (cx, cy) => [
    (cx - x - transform.ox) / transform.scaleX - 0.5,
    (cy - y - transform.oy) / transform.scaleY - 0.5,
  ];

  const [nx, ny, nz] = vol.dims;

  // Draw orthogonal slice crosshairs
  ctx.save();
  ctx.strokeStyle = colors.muted;
  ctx.globalAlpha = 0.45;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  let crossCol = 0;
  let crossRow = 0;
  if (plane === "axial") {
    crossCol = slices.sagittal;
    crossRow = ny - 1 - slices.coronal;
  } else if (plane === "coronal") {
    crossCol = slices.sagittal;
    crossRow = nz - 1 - slices.axial;
  } else {
    crossCol = slices.coronal;
    crossRow = nz - 1 - slices.axial;
  }
  const [chX, chY] = toCanvas(crossCol, crossRow);
  ctx.beginPath();
  ctx.moveTo(x + transform.ox, chY);
  ctx.lineTo(x + transform.ox + transform.drawW, chY);
  ctx.moveTo(chX, y + transform.oy);
  ctx.lineTo(chX, y + transform.oy + transform.drawH);
  ctx.stroke();
  ctx.restore();

  // Draw Z-level guides on sagittal & coronal panels (Z bounds, MCA Z, or sinus floor + graft top)
  if (plane === "sagittal" || plane === "coronal") {
    const drawZGuide = (zWorld, color, label, dashed = true) => {
      if (!Number.isFinite(zWorld)) return;
      const [, , fk] = worldToVoxel(
        vol.invAffine,
        voxelToWorld(vol.affine, (nx - 1) * 0.5, (ny - 1) * 0.5, 0)[0],
        voxelToWorld(vol.affine, (nx - 1) * 0.5, (ny - 1) * 0.5, 0)[1],
        zWorld,
      );
      if (fk < -0.5 || fk > nz - 0.5) return;
      const row = nz - 1 - fk;
      const [, ly] = toCanvas(0, row);
      if (ly < y + 18 || ly > y + h - 6) return;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = dashed ? 1.25 : 1.75;
      if (dashed) ctx.setLineDash([5, 3]);
      ctx.beginPath();
      ctx.moveTo(x + transform.ox, ly);
      ctx.lineTo(x + transform.ox + transform.drawW, ly);
      ctx.stroke();
      if (label) {
        ctx.fillStyle = color;
        ctx.font = "600 10px Inter, system-ui, sans-serif";
        ctx.fillText(label, x + transform.ox + 4, Math.max(y + 30, ly - 3));
      }
      ctx.restore();
    };

    if (mode === "airway") {
      if (Number.isFinite(zMinMm)) drawZGuide(zMinMm, colors.info, `Zmin ${zMinMm.toFixed(0)}`, true);
      if (Number.isFinite(zMaxMm)) drawZGuide(zMaxMm, colors.info, `Zmax ${zMaxMm.toFixed(0)}`, true);
      if (analysis?.mode === "airway" && analysis.metrics?.mca) {
        drawZGuide(
          analysis.metrics.mca.zMm,
          colors.danger,
          `Axial MCA ${analysis.metrics.mca.areaMm2.toFixed(0)} mm²`,
          false,
        );
      }
    } else if (analysis?.mode === "sinus" && analysis.metrics?.sinus) {
      const s = analysis.metrics.sinus;
      drawZGuide(s.floorZMm, colors.warn, `Floor ${s.floorZMm.toFixed(0)}`, true);
      if (s.graftLiftMm > 0) {
        drawZGuide(s.graftTopZMm, colors.warn, `+${s.graftLiftMm.toFixed(0)} mm`, false);
      }
    }
  }

  // Draw seed marker
  if (seedVox) {
    let sCol = 0;
    let sRow = 0;
    let onSlice = false;
    if (plane === "axial") {
      sCol = seedVox[0];
      sRow = ny - 1 - seedVox[1];
      onSlice = Math.abs(seedVox[2] - slice.index) <= 1;
    } else if (plane === "coronal") {
      sCol = seedVox[0];
      sRow = nz - 1 - seedVox[2];
      onSlice = Math.abs(seedVox[1] - slice.index) <= 1;
    } else {
      sCol = seedVox[1];
      sRow = nz - 1 - seedVox[2];
      onSlice = Math.abs(seedVox[0] - slice.index) <= 1;
    }
    const [sx, sy] = toCanvas(sCol, sRow);
    ctx.save();
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = onSlice ? 2 : 1.25;
    if (!onSlice) ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.arc(sx, sy, onSlice ? 6 : 4.5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(sx - 9, sy);
    ctx.lineTo(sx + 9, sy);
    ctx.moveTo(sx, sy - 9);
    ctx.lineTo(sx, sy + 9);
    ctx.stroke();
    ctx.restore();
  }

  // Border & header label
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

  const worldPt = voxelToWorld(
    vol.affine,
    plane === "sagittal" ? slice.index : slices.sagittal,
    plane === "coronal" ? slice.index : slices.coronal,
    plane === "axial" ? slice.index : slices.axial,
  );
  const titleMap = {
    axial: `Axial · Z = ${worldPt[2].toFixed(1)} mm (${slice.index + 1}/${nz})`,
    sagittal: `Sagittal · X = ${worldPt[0].toFixed(1)} mm (${slice.index + 1}/${nx})`,
    coronal: `Coronal · Y = ${worldPt[1].toFixed(1)} mm (${slice.index + 1}/${ny})`,
  };
  ctx.fillStyle = colors.fg;
  ctx.font = "600 12px Inter, system-ui, sans-serif";
  ctx.fillText(titleMap[plane], x + 10, y + 17);

  ctx.restore();

  return { plane, rect, slice, toCanvas, toSlice };
}

function drawAreaProfilePanel(ctx, {
  rect,
  vol,
  analysis,
  currentAxialIndex,
  colors,
}) {
  const { x, y, w, h } = rect;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  ctx.fillStyle = colors.bg;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

  const isSinus = analysis?.mode === "sinus";
  const title = analysis
    ? isSinus
      ? "Sinus Axial Area Profile & Virtual Graft"
      : "Airway Axial Cross-Sectional Area Profile"
    : "Axial Cross-Sectional Area Profile";
  ctx.fillStyle = colors.fg;
  ctx.font = "600 12px Inter, system-ui, sans-serif";
  ctx.fillText(title, x + 10, y + 17);

  const profile = analysis?.profile ?? [];
  if (!analysis || profile.length === 0) {
    ctx.fillStyle = colors.muted;
    ctx.font = "400 12px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(
      "Place a seed inside the cavity, then run Segment & Measure.",
      x + w * 0.5,
      y + h * 0.5,
    );
    ctx.restore();
    return null;
  }

  const padL = 48;
  const padR = 16;
  const padT = 44;
  const padB = 34;
  const plotX = x + padL;
  const plotY = y + padT;
  const plotW = Math.max(40, w - padL - padR);
  const plotH = Math.max(40, h - padT - padB);

  const zMin = profile[0].zMm;
  const zMax = profile[profile.length - 1].zMm;
  const zSpan = Math.max(1, zMax - zMin);
  const maxArea = Math.max(10, (analysis.metrics.maxAreaMm2 || 100) * 1.15);

  const xOfZ = (z) => plotX + ((z - zMin) / zSpan) * plotW;
  const yOfA = (a) => plotY + plotH - (a / maxArea) * plotH;

  // Subtitle summary badge
  ctx.font = "500 11px Inter, system-ui, sans-serif";
  if (isSinus && analysis.metrics.sinus) {
    const s = analysis.metrics.sinus;
    ctx.fillStyle = colors.warn;
    ctx.fillText(
      `Vol ${s.volumeCm3.toFixed(2)} cm³ · Graft (+${s.graftLiftMm.toFixed(0)} mm): ${s.graftVolumeCm3.toFixed(2)} cm³`,
      x + 10,
      y + 33,
    );
  } else if (analysis.metrics.mca) {
    const mca = analysis.metrics.mca;
    ctx.fillStyle = colors.danger;
    ctx.fillText(
      `Vol ${analysis.metrics.volumeCm3.toFixed(2)} cm³ · Axial MCA ${mca.areaMm2.toFixed(1)} mm² @ Z=${mca.zMm.toFixed(1)} mm`,
      x + 10,
      y + 33,
    );
  }

  // Horizontal grid lines & Y axis ticks
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 1;
  ctx.fillStyle = colors.muted;
  ctx.font = "400 10px Inter, system-ui, sans-serif";
  ctx.textAlign = "right";
  for (let i = 0; i <= 4; i++) {
    const frac = i / 4;
    const areaVal = maxArea * frac;
    const gy = yOfA(areaVal);
    ctx.beginPath();
    ctx.moveTo(plotX, gy);
    ctx.lineTo(plotX + plotW, gy);
    ctx.stroke();
    ctx.fillText(`${Math.round(areaVal)}`, plotX - 6, gy + 3);
  }

  // Virtual graft shaded band in sinus mode
  if (isSinus && analysis.metrics.sinus && analysis.metrics.sinus.graftLiftMm > 0) {
    const s = analysis.metrics.sinus;
    const gx0 = Math.max(plotX, Math.min(plotX + plotW, xOfZ(s.floorZMm)));
    const gx1 = Math.max(plotX, Math.min(plotX + plotW, xOfZ(s.graftTopZMm)));
    ctx.save();
    ctx.fillStyle = colors.warn;
    ctx.globalAlpha = 0.22;
    ctx.fillRect(gx0, plotY, Math.max(2, gx1 - gx0), plotH);
    ctx.restore();
  }

  // Area curve fill
  const curveColor = isSinus ? colors.info : colors.accent;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(xOfZ(profile[0].zMm), plotY + plotH);
  for (const pt of profile) {
    ctx.lineTo(xOfZ(pt.zMm), yOfA(pt.areaMm2));
  }
  ctx.lineTo(xOfZ(profile[profile.length - 1].zMm), plotY + plotH);
  ctx.closePath();
  ctx.fillStyle = curveColor;
  ctx.globalAlpha = 0.2;
  ctx.fill();
  ctx.restore();

  // Area curve stroke
  ctx.strokeStyle = curveColor;
  ctx.lineWidth = 2;
  ctx.beginPath();
  profile.forEach((pt, idx) => {
    const px = xOfZ(pt.zMm);
    const py = yOfA(pt.areaMm2);
    if (idx === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.stroke();

  // Current axial slice vertical indicator
  if (vol && Number.isFinite(currentAxialIndex)) {
    const [nx, ny] = vol.dims;
    const curZ = voxelToWorld(vol.affine, (nx - 1) * 0.5, (ny - 1) * 0.5, currentAxialIndex)[2];
    if (curZ >= zMin - 1e-3 && curZ <= zMax + 1e-3) {
      const cx = xOfZ(curZ);
      ctx.save();
      ctx.strokeStyle = colors.fg;
      ctx.globalAlpha = 0.6;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, plotY);
      ctx.lineTo(cx, plotY + plotH);
      ctx.stroke();
      ctx.restore();
    }
  }

  // Highlight MCA point in airway mode
  if (!isSinus && analysis.metrics.mca) {
    const mca = analysis.metrics.mca;
    const mx = xOfZ(mca.zMm);
    const my = yOfA(mca.areaMm2);
    ctx.save();
    ctx.strokeStyle = colors.danger;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(mx, plotY);
    ctx.lineTo(mx, plotY + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = colors.danger;
    ctx.beginPath();
    ctx.arc(mx, my, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Axes labels
  ctx.fillStyle = colors.muted;
  ctx.font = "400 10px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(`${zMin.toFixed(0)}`, plotX, plotY + plotH + 14);
  ctx.textAlign = "center";
  ctx.fillText("Z (mm)", plotX + plotW * 0.5, plotY + plotH + 25);
  ctx.textAlign = "right";
  ctx.fillText(`${zMax.toFixed(0)}`, plotX + plotW, plotY + plotH + 14);

  ctx.save();
  ctx.translate(x + 12, plotY + plotH * 0.5);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = "center";
  ctx.fillText("Area (mm²)", 0, 0);
  ctx.restore();

  ctx.restore();

  return { plotX, plotY, plotW, plotH, zMin, zMax };
}

/**
 * Render an immutable frozen snapshot to a 1024x768 PNG Uint8Array.
 * Never reads live mutable viewer state after the run finishes.
 */
export function renderFrozenSnapshotPng(snapshot, referenceEl = null) {
  const width = 1024;
  const height = 768;
  const offscreen = document.createElement("canvas");
  offscreen.width = width;
  offscreen.height = height;
  const ctx = offscreen.getContext("2d");
  const colors = resolveThemeCanvasColors(referenceEl);

  const halfW = Math.floor(width / 2);
  const halfH = Math.floor(height / 2);
  const panels = [
    { plane: "axial", rect: { x: 0, y: 0, w: halfW, h: halfH } },
    { plane: "sagittal", rect: { x: halfW, y: 0, w: width - halfW, h: halfH } },
    { plane: "coronal", rect: { x: 0, y: halfH, w: halfW, h: height - halfH } },
  ];
  const profileRect = { x: halfW, y: halfH, w: width - halfW, h: height - halfH };

  for (const p of panels) {
    drawOrthoPanel(ctx, {
      vol: snapshot.vol,
      mask: snapshot.mask,
      graftMask: snapshot.graftMask,
      plane: p.plane,
      sliceIndex: snapshot.slices[p.plane],
      rect: p.rect,
      windowWidth: snapshot.windowWidth,
      windowCenter: snapshot.windowCenter,
      zoom: 1,
      panX: 0,
      panY: 0,
      showMask: true,
      mode: snapshot.analysis.mode,
      colors,
      slices: snapshot.slices,
      seedVox: snapshot.seedVox,
      analysis: snapshot.analysis,
      zMinMm: snapshot.zMinMm,
      zMaxMm: snapshot.zMaxMm,
    });
  }

  drawAreaProfilePanel(ctx, {
    rect: profileRect,
    vol: snapshot.vol,
    analysis: snapshot.analysis,
    currentAxialIndex: snapshot.slices.axial,
    colors,
  });

  return canvasToPngBytes(offscreen);
}

/**
 * Create an interactive multiplanar + area-profile canvas controller.
 */
export function createMprCanvasController(canvas, callbacks = {}) {
  let vol = null;
  let mask = null;
  let graftMask = null;
  let analysis = null;
  let mode = "airway";
  let viewLayout = "mpr"; // "mpr" | "axial"
  let showMask = true;
  let windowWidth = 2200;
  let windowCenter = 200;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let zMinMm = null;
  let zMaxMm = null;
  let seedMm = null;
  let slices = { axial: 0, sagittal: 0, coronal: 0 };

  let lastPanels = [];
  let lastProfileHit = null;
  let dragState = null;

  function computeSeedVox() {
    if (!vol || !seedMm) return null;
    const [fi, fj, fk] = worldToVoxel(vol.invAffine, seedMm[0], seedMm[1], seedMm[2]);
    return [Math.round(fi), Math.round(fj), Math.round(fk)];
  }

  function resizeToDisplay() {
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(320, Math.floor(rect.width || 800));
    const cssH = Math.max(240, Math.floor(rect.height || 560));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    return { cssW, cssH, dpr };
  }

  function render() {
    const { cssW, cssH, dpr } = resizeToDisplay();
    const ctx = canvas.getContext("2d");
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const colors = resolveThemeCanvasColors(canvas);
    ctx.fillStyle = colors.bg;
    ctx.fillRect(0, 0, cssW, cssH);

    lastPanels = [];
    lastProfileHit = null;
    if (!vol) {
      ctx.restore();
      return;
    }

    const seedVox = computeSeedVox();
    if (viewLayout === "axial") {
      const leftW = Math.floor(cssW * 0.62);
      const axialInfo = drawOrthoPanel(ctx, {
        vol,
        mask,
        graftMask,
        plane: "axial",
        sliceIndex: slices.axial,
        rect: { x: 0, y: 0, w: leftW, h: cssH },
        windowWidth,
        windowCenter,
        zoom,
        panX,
        panY,
        showMask,
        mode,
        colors,
        slices,
        seedVox,
        analysis,
        zMinMm,
        zMaxMm,
      });
      lastPanels.push(axialInfo);
      lastProfileHit = drawAreaProfilePanel(ctx, {
        rect: { x: leftW, y: 0, w: cssW - leftW, h: cssH },
        vol,
        analysis,
        currentAxialIndex: slices.axial,
        colors,
      });
    } else {
      const halfW = Math.floor(cssW / 2);
      const halfH = Math.floor(cssH / 2);
      const panelDefs = [
        { plane: "axial", rect: { x: 0, y: 0, w: halfW, h: halfH } },
        { plane: "sagittal", rect: { x: halfW, y: 0, w: cssW - halfW, h: halfH } },
        { plane: "coronal", rect: { x: 0, y: halfH, w: halfW, h: cssH - halfH } },
      ];
      for (const p of panelDefs) {
        const info = drawOrthoPanel(ctx, {
          vol,
          mask,
          graftMask,
          plane: p.plane,
          sliceIndex: slices[p.plane],
          rect: p.rect,
          windowWidth,
          windowCenter,
          zoom,
          panX,
          panY,
          showMask,
          mode,
          colors,
          slices,
          seedVox,
          analysis,
          zMinMm,
          zMaxMm,
        });
        lastPanels.push(info);
      }
      lastProfileHit = drawAreaProfilePanel(ctx, {
        rect: { x: halfW, y: halfH, w: cssW - halfW, h: cssH - halfH },
        vol,
        analysis,
        currentAxialIndex: slices.axial,
        colors,
      });
    }
    ctx.restore();
  }

  function canvasCoordsFromEvent(event) {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  function hitTestPanel(cx, cy) {
    for (const p of lastPanels) {
      const { x, y, w, h } = p.rect;
      if (cx >= x && cx <= x + w && cy >= y && cy <= y + h) {
        return p;
      }
    }
    return null;
  }

  function slicePointToVoxel(panel, cx, cy) {
    if (!vol) return null;
    const [col, row] = panel.toSlice(cx, cy);
    const [nx, ny, nz] = vol.dims;
    let i = 0;
    let j = 0;
    let k = 0;
    if (panel.plane === "axial") {
      i = Math.round(col);
      j = Math.round(ny - 1 - row);
      k = panel.slice.index;
    } else if (panel.plane === "coronal") {
      i = Math.round(col);
      j = panel.slice.index;
      k = Math.round(nz - 1 - row);
    } else {
      i = panel.slice.index;
      j = Math.round(col);
      k = Math.round(nz - 1 - row);
    }
    if (i < 0 || i >= nx || j < 0 || j >= ny || k < 0 || k >= nz) return null;
    return [i, j, k];
  }

  function handlePointerDown(event) {
    if (!vol || event.button !== 0) return;
    canvas.focus({ preventScroll: true });
    const [cx, cy] = canvasCoordsFromEvent(event);
    dragState = {
      pointerId: event.pointerId,
      startX: cx,
      startY: cy,
      startPanX: panX,
      startPanY: panY,
      moved: false,
    };
    canvas.setPointerCapture?.(event.pointerId);
  }

  function handlePointerMove(event) {
    if (!vol) return;
    const [cx, cy] = canvasCoordsFromEvent(event);
    if (dragState && dragState.pointerId === event.pointerId) {
      const dx = cx - dragState.startX;
      const dy = cy - dragState.startY;
      if (Math.hypot(dx, dy) >= 5) {
        dragState.moved = true;
        panX = dragState.startPanX + dx;
        panY = dragState.startPanY + dy;
        render();
      }
      return;
    }

    const panel = hitTestPanel(cx, cy);
    if (!panel) return;
    const vox = slicePointToVoxel(panel, cx, cy);
    if (!vox) return;
    const [i, j, k] = vox;
    const [nx, ny] = vol.dims;
    const intensity = vol.data[i + j * nx + k * nx * ny];
    const worldMm = voxelToWorld(vol.affine, i, j, k);
    callbacks.onHover?.({ plane: panel.plane, voxel: vox, worldMm, intensity });
  }

  function handlePointerUp(event) {
    if (!vol || !dragState || dragState.pointerId !== event.pointerId) return;
    const wasDrag = dragState.moved;
    dragState = null;
    canvas.releasePointerCapture?.(event.pointerId);
    if (wasDrag) return;

    const [cx, cy] = canvasCoordsFromEvent(event);
    const panel = hitTestPanel(cx, cy);
    if (panel) {
      const vox = slicePointToVoxel(panel, cx, cy);
      if (vox) {
        const worldMm = voxelToWorld(vol.affine, vox[0], vox[1], vox[2]);
        slices = { sagittal: vox[0], coronal: vox[1], axial: vox[2] };
        seedMm = worldMm;
        callbacks.onPlaceSeed?.(worldMm, vox, slices);
        render();
      }
      return;
    }

    if (lastProfileHit && analysis?.profile?.length) {
      const { plotX, plotY, plotW, plotH, zMin, zMax } = lastProfileHit;
      if (cx >= plotX && cx <= plotX + plotW && cy >= plotY && cy <= plotY + plotH) {
        const frac = Math.max(0, Math.min(1, (cx - plotX) / Math.max(1, plotW)));
        const targetZ = zMin + frac * (zMax - zMin);
        let best = analysis.profile[0];
        let bestDist = Infinity;
        for (const row of analysis.profile) {
          const d = Math.abs(row.zMm - targetZ);
          if (d < bestDist) {
            bestDist = d;
            best = row;
          }
        }
        slices.axial = best.sliceIndex;
        callbacks.onChangeSlices?.({ ...slices });
        render();
      }
    }
  }

  function handleWheel(event) {
    if (!vol) return;
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoom = Math.max(0.5, Math.min(4, Math.round(zoom * factor * 100) / 100));
      callbacks.onZoomChange?.(zoom);
      render();
      return;
    }
    const [cx, cy] = canvasCoordsFromEvent(event);
    const panel = hitTestPanel(cx, cy);
    if (!panel) return;
    const step = event.deltaY > 0 ? 1 : -1;
    const [nx, ny, nz] = vol.dims;
    if (panel.plane === "axial") {
      slices.axial = Math.max(0, Math.min(nz - 1, slices.axial + step));
    } else if (panel.plane === "sagittal") {
      slices.sagittal = Math.max(0, Math.min(nx - 1, slices.sagittal + step));
    } else {
      slices.coronal = Math.max(0, Math.min(ny - 1, slices.coronal + step));
    }
    callbacks.onChangeSlices?.({ ...slices });
    render();
  }

  function handleKeyDown(event) {
    if (!vol) return;
    const [nx, ny, nz] = vol.dims;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      slices.axial = Math.min(nz - 1, slices.axial + 1);
      callbacks.onChangeSlices?.({ ...slices });
      render();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      slices.axial = Math.max(0, slices.axial - 1);
      callbacks.onChangeSlices?.({ ...slices });
      render();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      slices.sagittal = Math.min(nx - 1, slices.sagittal + 1);
      callbacks.onChangeSlices?.({ ...slices });
      render();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      slices.sagittal = Math.max(0, slices.sagittal - 1);
      callbacks.onChangeSlices?.({ ...slices });
      render();
    } else if (event.key === "0") {
      event.preventDefault();
      zoom = 1;
      panX = 0;
      panY = 0;
      callbacks.onZoomChange?.(zoom);
      render();
    }
  }

  canvas.addEventListener("pointerdown", handlePointerDown);
  canvas.addEventListener("pointermove", handlePointerMove);
  canvas.addEventListener("pointerup", handlePointerUp);
  canvas.addEventListener("pointercancel", () => {
    dragState = null;
  });
  canvas.addEventListener("wheel", handleWheel, { passive: false });
  canvas.addEventListener("keydown", handleKeyDown);

  const resizeObserver = new ResizeObserver(() => render());
  resizeObserver.observe(canvas);

  const themeObserver = new MutationObserver(() => render());
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-neurodesk-theme", "data-theme"],
  });

  return {
    setVolume(newVol) {
      vol = newVol;
      mask = null;
      graftMask = null;
      analysis = null;
      zoom = 1;
      panX = 0;
      panY = 0;
      if (vol) {
        slices = {
          sagittal: Math.floor(vol.dims[0] / 2),
          coronal: Math.floor(vol.dims[1] / 2),
          axial: Math.floor(vol.dims[2] / 2),
        };
      }
      render();
    },
    setSegmentation(newMask, newGraftMask, newAnalysis) {
      mask = newMask;
      graftMask = newGraftMask;
      analysis = newAnalysis;
      render();
    },
    setSeedMm(newSeedMm, centerSlices = false) {
      seedMm = newSeedMm ? [...newSeedMm] : null;
      if (vol && seedMm && centerSlices) {
        const [fi, fj, fk] = worldToVoxel(vol.invAffine, seedMm[0], seedMm[1], seedMm[2]);
        const [nx, ny, nz] = vol.dims;
        slices = {
          sagittal: Math.max(0, Math.min(nx - 1, Math.round(fi))),
          coronal: Math.max(0, Math.min(ny - 1, Math.round(fj))),
          axial: Math.max(0, Math.min(nz - 1, Math.round(fk))),
        };
      }
      render();
    },
    setSlices(nextSlices) {
      if (!vol) return;
      const [nx, ny, nz] = vol.dims;
      slices = {
        sagittal: Math.max(0, Math.min(nx - 1, Math.round(nextSlices.sagittal ?? slices.sagittal))),
        coronal: Math.max(0, Math.min(ny - 1, Math.round(nextSlices.coronal ?? slices.coronal))),
        axial: Math.max(0, Math.min(nz - 1, Math.round(nextSlices.axial ?? slices.axial))),
      };
      render();
    },
    getSlices() {
      return { ...slices };
    },
    setDisplayOptions(opts = {}) {
      if (opts.mode !== undefined) mode = opts.mode;
      if (opts.viewLayout !== undefined) viewLayout = opts.viewLayout;
      if (opts.showMask !== undefined) showMask = Boolean(opts.showMask);
      if (Number.isFinite(opts.windowWidth)) windowWidth = opts.windowWidth;
      if (Number.isFinite(opts.windowCenter)) windowCenter = opts.windowCenter;
      if (Number.isFinite(opts.zoom)) zoom = Math.max(0.5, Math.min(4, opts.zoom));
      if (opts.zMinMm !== undefined) zMinMm = opts.zMinMm;
      if (opts.zMaxMm !== undefined) zMaxMm = opts.zMaxMm;
      render();
    },
    resetView() {
      zoom = 1;
      panX = 0;
      panY = 0;
      callbacks.onZoomChange?.(zoom);
      render();
    },
    render,
    destroy() {
      canvas.removeEventListener("pointerdown", handlePointerDown);
      canvas.removeEventListener("pointermove", handlePointerMove);
      canvas.removeEventListener("pointerup", handlePointerUp);
      canvas.removeEventListener("wheel", handleWheel);
      canvas.removeEventListener("keydown", handleKeyDown);
      resizeObserver.disconnect();
      themeObserver.disconnect();
    },
  };
}
