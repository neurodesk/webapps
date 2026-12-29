// Interactive 3-panel Canvas 2D TMJ MPR viewer (Axial + Oblique Sagittal + Oblique Coronal)
// and frozen-snapshot multi-panel PNG exporter.
import {
  add3,
  deriveOrthoOrientationLabels,
  extractOrthoSlice,
  sampleVolumeWorld,
  scale3,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import {
  canvasToPngBytes,
  drawSliceInPanel,
  resolveThemeCanvasColors,
} from "@neurodesk/dental-core/mprViewer";
import {
  computeCondylarFrame,
  extractTmjObliqueSlices,
  obliqueSlicePxToWorld,
  worldToObliqueSlicePx,
} from "./core/tmjSpace.js";
import { DEFAULT_LEFT_ANGLE_DEG, DEFAULT_RIGHT_ANGLE_DEG } from "./config.js";

const WINDOW_WIDTH = 2200;
const WINDOW_CENTER = 400;
const HANDLE_HIT_RADIUS_PX = 14;
const SAGITTAL_KEYS = ["ajs", "sjs", "pjs"];
const CORONAL_KEYS = ["mjs", "cjs", "ljs"];

function spaceColor(key, palette) {
  if (key === "ajs" || key === "mjs") return palette.info;
  if (key === "sjs" || key === "cjs") return palette.accent;
  return palette.warn;
}

function drawOrientationBadge(ctx, text, x, y, palette) {
  ctx.save();
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  ctx.fillStyle = palette.muted;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y);
  ctx.restore();
}

function drawLabelPill(ctx, text, x, y, color, palette) {
  ctx.save();
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  const padX = 5;
  const w = ctx.measureText(text).width + padX * 2;
  const h = 16;
  ctx.fillStyle = palette.bg;
  ctx.globalAlpha = 0.86;
  ctx.fillRect(x - w * 0.5, y - h * 0.5, w, h);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.strokeRect(x - w * 0.5, y - h * 0.5, w, h);
  ctx.fillStyle = palette.fg;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y + 0.5);
  ctx.restore();
}

function worldToAxialSlicePx(volume, worldMm) {
  const [fi, fj] = worldToVoxel(volume.invAffine, worldMm[0], worldMm[1], worldMm[2]);
  const ny = volume.dims[1];
  return { col: fi, row: ny - 1 - fj };
}

function axialSlicePxToWorld(volume, col, row, axialIndex) {
  const ny = volume.dims[1];
  return voxelToWorld(volume.affine, col, ny - 1 - row, axialIndex);
}

function drawAxialOverlay(ctx, volume, transform, panelRect, {
  rightCenterMm,
  rightAngleDeg,
  leftCenterMm,
  leftAngleDeg,
  activeSide,
  sideMode,
  palette,
}) {
  const drawSide = (side, centerMm, angleDeg) => {
    if (!centerMm) return;
    if (sideMode === "right" && side !== "right") return;
    if (sideMode === "left" && side !== "left") return;

    const frame = computeCondylarFrame(centerMm, angleDeg, side);
    const isActive = side === activeSide;
    const axisColor = isActive ? palette.accent : palette.info;

    const cPx = worldToAxialSlicePx(volume, centerMm);
    const [cx, cy] = transform.toCanvas(cPx.col, cPx.row);

    // Mediolateral condylar long axis (solid line, ±12 mm)
    const uA = worldToAxialSlicePx(volume, add3(centerMm, scale3(frame.mediolateralAxis, -12)));
    const uB = worldToAxialSlicePx(volume, add3(centerMm, scale3(frame.mediolateralAxis, 12)));
    const [ux1, uy1] = transform.toCanvas(uA.col, uA.row);
    const [ux2, uy2] = transform.toCanvas(uB.col, uB.row);

    // Perpendicular oblique sagittal cut plane (dashed line, ±10 mm)
    const vA = worldToAxialSlicePx(volume, add3(centerMm, scale3(frame.anteroposteriorAxis, -10)));
    const vB = worldToAxialSlicePx(volume, add3(centerMm, scale3(frame.anteroposteriorAxis, 10)));
    const [vx1, vy1] = transform.toCanvas(vA.col, vA.row);
    const [vx2, vy2] = transform.toCanvas(vB.col, vB.row);

    ctx.save();
    ctx.beginPath();
    ctx.rect(panelRect.x + 1, panelRect.y + 1, panelRect.w - 2, panelRect.h - 2);
    ctx.clip();

    // Long axis
    ctx.strokeStyle = axisColor;
    ctx.lineWidth = isActive ? 2.2 : 1.5;
    ctx.beginPath();
    ctx.moveTo(ux1, uy1);
    ctx.lineTo(ux2, uy2);
    ctx.stroke();

    // Sagittal plane normal indicator
    ctx.strokeStyle = palette.warn;
    ctx.lineWidth = isActive ? 1.5 : 1.1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(vx1, vy1);
    ctx.lineTo(vx2, vy2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Center marker
    ctx.fillStyle = axisColor;
    ctx.beginPath();
    ctx.arc(cx, cy, isActive ? 5 : 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = palette.bg;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const tag = `${side === "right" ? "R" : "L"} ${angleDeg.toFixed(0)}°`;
    drawLabelPill(ctx, tag, cx, Math.max(panelRect.y + 30, cy - 16), axisColor, palette);
    ctx.restore();
  };

  drawSide("right", rightCenterMm, rightAngleDeg);
  drawSide("left", leftCenterMm, leftAngleDeg);

  // Orientation markers derived from the RAS+ affine
  const orient = deriveOrthoOrientationLabels(volume.affine, "axial");
  drawOrientationBadge(ctx, orient.top, panelRect.x + panelRect.w * 0.5, panelRect.y + 28, palette);
  drawOrientationBadge(ctx, orient.bottom, panelRect.x + panelRect.w * 0.5, panelRect.y + panelRect.h - 10, palette);
  drawOrientationBadge(ctx, orient.left, panelRect.x + 12, panelRect.y + panelRect.h * 0.5, palette);
  drawOrientationBadge(ctx, orient.right, panelRect.x + panelRect.w - 12, panelRect.y + panelRect.h * 0.5, palette);
}

function drawObliqueSpaceOverlay(ctx, slice, transform, panelRect, {
  plane,
  frame,
  spaces,
  pullinger,
  palette,
  handlesOut = null,
}) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(panelRect.x + 1, panelRect.y + 1, panelRect.w - 2, panelRect.h - 2);
  ctx.clip();

  // Condyle center crosshair
  const centerPx = worldToObliqueSlicePx(slice, frame.centerMm);
  const [ccx, ccy] = transform.toCanvas(centerPx.col, centerPx.row);
  ctx.strokeStyle = palette.muted;
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(ccx - 8, ccy);
  ctx.lineTo(ccx + 8, ccy);
  ctx.moveTo(ccx, ccy - 8);
  ctx.lineTo(ccx, ccy + 8);
  ctx.stroke();
  ctx.setLineDash([]);

  const keys = plane === "sagittal" ? SAGITTAL_KEYS : CORONAL_KEYS;
  if (spaces) {
    for (const key of keys) {
      const sp = spaces[key];
      if (!sp?.condylePointMm || !sp?.fossaPointMm) continue;
      const cPx = worldToObliqueSlicePx(slice, sp.condylePointMm);
      const fPx = worldToObliqueSlicePx(slice, sp.fossaPointMm);
      const [x1, y1] = transform.toCanvas(cPx.col, cPx.row);
      const [x2, y2] = transform.toCanvas(fPx.col, fPx.row);
      const col = spaceColor(key, palette);

      ctx.strokeStyle = col;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();

      for (const [hx, hy, endpoint] of [
        [x1, y1, "condylePointMm"],
        [x2, y2, "fossaPointMm"],
      ]) {
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(hx, hy, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = palette.bg;
        ctx.lineWidth = 1.2;
        ctx.stroke();
        if (handlesOut) {
          handlesOut.push({
            plane,
            key,
            endpoint,
            cx: hx,
            cy: hy,
            slice,
            transform,
          });
        }
      }

      // Label offset radially outward from center to reduce overlap
      const mx = (x1 + x2) * 0.5;
      const my = (y1 + y2) * 0.5;
      const dx = x2 - x1;
      const dy = y2 - y1;
      const len = Math.max(1, Math.hypot(dx, dy));
      const lx = mx + (dx / len) * 18;
      const ly = my + (dy / len) * 14;
      const valStr = Number.isFinite(sp.distanceMm) ? `${sp.distanceMm.toFixed(2)}` : "—";
      drawLabelPill(ctx, `${sp.shortLabel} ${valStr}`, lx, ly, col, palette);
    }
  }

  if (plane === "sagittal" && pullinger && Number.isFinite(pullinger.linearRatioPct)) {
    const sign = pullinger.linearRatioPct >= 0 ? "+" : "";
    const text = `Pullinger ${sign}${pullinger.linearRatioPct.toFixed(1)}%`;
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    const tw = ctx.measureText(text).width + 12;
    drawLabelPill(
      ctx,
      text,
      panelRect.x + panelRect.w - tw * 0.5 - 8,
      panelRect.y + panelRect.h - 14,
      palette.accent,
      palette,
    );
  }

  ctx.restore();

  // Orientation markers
  drawOrientationBadge(ctx, "S", panelRect.x + panelRect.w * 0.5, panelRect.y + 28, palette);
  drawOrientationBadge(ctx, "I", panelRect.x + panelRect.w * 0.5, panelRect.y + panelRect.h - 10, palette);
  if (plane === "sagittal") {
    drawOrientationBadge(ctx, "P", panelRect.x + 12, panelRect.y + panelRect.h * 0.5, palette);
    drawOrientationBadge(ctx, "A", panelRect.x + panelRect.w - 12, panelRect.y + panelRect.h * 0.5, palette);
  } else {
    const leftLabel = frame.medialSign < 0 ? "M" : "L";
    const rightLabel = frame.medialSign < 0 ? "L" : "M";
    drawOrientationBadge(ctx, leftLabel, panelRect.x + 12, panelRect.y + panelRect.h * 0.5, palette);
    drawOrientationBadge(ctx, rightLabel, panelRect.x + panelRect.w - 12, panelRect.y + panelRect.h * 0.5, palette);
  }
}

function drawPlaceholderPanel(ctx, rect, title, message, palette) {
  ctx.save();
  ctx.fillStyle = palette.bg;
  ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1);
  ctx.fillStyle = palette.fg;
  ctx.font = "600 12px Inter, system-ui, sans-serif";
  ctx.fillText(title, rect.x + 10, rect.y + 16);
  ctx.fillStyle = palette.muted;
  ctx.font = "400 12px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(message, rect.x + rect.w * 0.5, rect.y + rect.h * 0.5);
  ctx.restore();
}

export function createTmjViewer(canvas, callbacks = {}) {
  let state = {
    volume: null,
    axialIndex: 0,
    sideMode: "bilateral",
    activeSide: "right",
    rightCenterMm: null,
    rightAngleDeg: DEFAULT_RIGHT_ANGLE_DEG,
    leftCenterMm: null,
    leftAngleDeg: DEFAULT_LEFT_ANGLE_DEG,
    analysis: null,
    invert: false,
    zoom: 1,
    panX: 0,
    panY: 0,
  };

  let panels = [];
  let handles = [];
  let dragMode = null; // null | { kind: 'axial' } | { kind: 'pan', startX, startY, ox, oy } | { kind: 'handle', handle }
  let activePointerId = null;
  let dpr = 1;

  function cancelDrag() {
    if (!dragMode) return;
    if (activePointerId !== null) {
      try {
        canvas.releasePointerCapture?.(activePointerId);
      } catch {
        // Ignore if pointer capture is no longer active.
      }
      activePointerId = null;
    }
    dragMode = null;
  }

  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(240, Math.round(rect.width || canvas.clientWidth || 720));
    const h = Math.max(300, Math.round(rect.height || canvas.clientHeight || 520));
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    return { w, h };
  }

  function layoutRects(w, h) {
    if (w < 460) {
      const h1 = Math.round(h * 0.34);
      const h2 = Math.round((h - h1) * 0.5);
      return {
        axial: { x: 0, y: 0, w, h: h1 },
        sagittal: { x: 0, y: h1, w, h: h2 },
        coronal: { x: 0, y: h1 + h2, w, h: h - h1 - h2 },
      };
    }
    const topH = Math.round(h * 0.43);
    const botH = h - topH;
    const halfW = Math.floor(w * 0.5);
    return {
      axial: { x: 0, y: 0, w, h: topH },
      sagittal: { x: 0, y: topH, w: halfW, h: botH },
      coronal: { x: halfW, y: topH, w: w - halfW, h: botH },
    };
  }

  function render() {
    const { w, h } = resizeCanvas();
    const ctx = canvas.getContext("2d");
    const palette = resolveThemeCanvasColors(canvas);

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);

    panels = [];
    handles = [];

    if (!state.volume) {
      ctx.restore();
      return;
    }

    const rects = layoutRects(w, h);
    const axialSlice = extractOrthoSlice(state.volume, "axial", state.axialIndex);
    const axialZ = voxelToWorld(state.volume.affine, 0, 0, axialSlice.index)[2];
    const axialTransform = drawSliceInPanel(ctx, axialSlice, rects.axial, {
      windowWidth: WINDOW_WIDTH,
      windowCenter: WINDOW_CENTER,
      invert: state.invert,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
      title: `Axial · z = ${axialZ.toFixed(1)} mm (slice ${axialSlice.index + 1}/${state.volume.dims[2]})`,
      colors: palette,
    });

    drawAxialOverlay(ctx, state.volume, axialTransform, rects.axial, {
      rightCenterMm: state.rightCenterMm,
      rightAngleDeg: state.rightAngleDeg,
      leftCenterMm: state.leftCenterMm,
      leftAngleDeg: state.leftAngleDeg,
      activeSide: state.activeSide,
      sideMode: state.sideMode,
      palette,
    });
    panels.push({ id: "axial", rect: rects.axial, slice: axialSlice, transform: axialTransform });

    const side = state.activeSide;
    const activeCenter = side === "right" ? state.rightCenterMm : state.leftCenterMm;
    const activeAngle = side === "right" ? state.rightAngleDeg : state.leftAngleDeg;
    const sideLabel = side === "right" ? "Right" : "Left";
    const sideAnalysis = state.analysis?.[side] ?? null;

    if (!activeCenter) {
      drawPlaceholderPanel(
        ctx,
        rects.sagittal,
        `${sideLabel} Oblique Sagittal`,
        `Click ${sideLabel.toLowerCase()} condyle on Axial slice`,
        palette,
      );
      drawPlaceholderPanel(
        ctx,
        rects.coronal,
        `${sideLabel} Oblique Coronal`,
        `Click ${sideLabel.toLowerCase()} condyle on Axial slice`,
        palette,
      );
      ctx.restore();
      return;
    }

    const oblique = sideAnalysis
      ? {
          frame: sideAnalysis.frame,
          sagittal: sideAnalysis.sagittal,
          coronal: sideAnalysis.coronal,
        }
      : extractTmjObliqueSlices(state.volume, {
          centerMm: activeCenter,
          horizontalAngleDeg: activeAngle,
          side,
        });

    const sagTransform = drawSliceInPanel(ctx, oblique.sagittal, rects.sagittal, {
      windowWidth: WINDOW_WIDTH,
      windowCenter: WINDOW_CENTER,
      invert: state.invert,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
      title: `${sideLabel} Oblique Sagittal (${activeAngle.toFixed(0)}° perp.)`,
      colors: palette,
    });
    drawObliqueSpaceOverlay(ctx, oblique.sagittal, sagTransform, rects.sagittal, {
      plane: "sagittal",
      frame: oblique.frame,
      spaces: sideAnalysis?.spaces ?? null,
      pullinger: sideAnalysis?.pullinger ?? null,
      palette,
      handlesOut: handles,
    });
    panels.push({
      id: "sagittal",
      rect: rects.sagittal,
      slice: oblique.sagittal,
      transform: sagTransform,
    });

    const corTransform = drawSliceInPanel(ctx, oblique.coronal, rects.coronal, {
      windowWidth: WINDOW_WIDTH,
      windowCenter: WINDOW_CENTER,
      invert: state.invert,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
      title: `${sideLabel} Oblique Coronal (${activeAngle.toFixed(0)}° axis)`,
      colors: palette,
    });
    drawObliqueSpaceOverlay(ctx, oblique.coronal, corTransform, rects.coronal, {
      plane: "coronal",
      frame: oblique.frame,
      spaces: sideAnalysis?.spaces ?? null,
      pullinger: null,
      palette,
      handlesOut: handles,
    });
    panels.push({
      id: "coronal",
      rect: rects.coronal,
      slice: oblique.coronal,
      transform: corTransform,
    });

    ctx.restore();
  }

  function eventPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  function hitPanel(cx, cy) {
    return panels.find(
      (p) =>
        cx >= p.rect.x &&
        cx <= p.rect.x + p.rect.w &&
        cy >= p.rect.y &&
        cy <= p.rect.y + p.rect.h,
    );
  }

  function hitHandle(cx, cy) {
    let best = null;
    let bestDist = HANDLE_HIT_RADIUS_PX;
    for (const h of handles) {
      const d = Math.hypot(cx - h.cx, cy - h.cy);
      if (d <= bestDist) {
        bestDist = d;
        best = h;
      }
    }
    return best;
  }

  function emitAxialPlacement(panel, cx, cy) {
    const [col, row] = panel.transform.toSlice(cx, cy);
    const clampedCol = Math.max(0, Math.min(state.volume.dims[0] - 1, col));
    const clampedRow = Math.max(0, Math.min(state.volume.dims[1] - 1, row));
    const worldMm = axialSlicePxToWorld(
      state.volume,
      clampedCol,
      clampedRow,
      panel.slice.index,
    );
    callbacks.onPlaceCenter?.(state.activeSide, worldMm);
  }

  function onPointerDown(event) {
    if (!state.volume || callbacks.isBusy?.()) {
      cancelDrag();
      return;
    }
    const [cx, cy] = eventPoint(event);

    if (event.button === 1 || event.altKey) {
      dragMode = { kind: "pan", startX: cx, startY: cy, ox: state.panX, oy: state.panY };
      activePointerId = event.pointerId;
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }
    if (event.button !== 0) return;

    const handle = hitHandle(cx, cy);
    if (handle) {
      dragMode = { kind: "handle", handle };
      activePointerId = event.pointerId;
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }

    const panel = hitPanel(cx, cy);
    if (panel?.id === "axial") {
      dragMode = { kind: "axial", panel };
      activePointerId = event.pointerId;
      canvas.setPointerCapture?.(event.pointerId);
      emitAxialPlacement(panel, cx, cy);
    }
  }

  function onPointerMove(event) {
    if (!state.volume) return;
    if (callbacks.isBusy?.()) {
      cancelDrag();
      return;
    }
    const [cx, cy] = eventPoint(event);

    if (dragMode) {
      if (dragMode.kind === "pan") {
        state.panX = dragMode.ox + (cx - dragMode.startX);
        state.panY = dragMode.oy + (cy - dragMode.startY);
        render();
        return;
      }
      if (dragMode.kind === "axial") {
        emitAxialPlacement(dragMode.panel, cx, cy);
        return;
      }
      if (dragMode.kind === "handle") {
        const h = dragMode.handle;
        const [col, row] = h.transform.toSlice(cx, cy);
        const clampedCol = Math.max(0, Math.min(h.slice.width - 1, col));
        const clampedRow = Math.max(0, Math.min(h.slice.height - 1, row));
        const worldMm = obliqueSlicePxToWorld(h.slice, clampedCol, clampedRow);
        callbacks.onMoveLandmark?.(state.activeSide, h.key, h.endpoint, worldMm);
        return;
      }
    }

    const panel = hitPanel(cx, cy);
    if (!panel) return;
    const [col, row] = panel.transform.toSlice(cx, cy);
    if (col < 0 || row < 0 || col > panel.slice.width - 1 || row > panel.slice.height - 1) {
      return;
    }
    const worldMm =
      panel.id === "axial"
        ? axialSlicePxToWorld(state.volume, col, row, panel.slice.index)
        : obliqueSlicePxToWorld(panel.slice, col, row);
    const hu = sampleVolumeWorld(state.volume, worldMm[0], worldMm[1], worldMm[2], -1000);
    callbacks.onHover?.({ panel: panel.id, worldMm, hu });
  }

  function onPointerUp(event) {
    if (!dragMode) return;
    try {
      canvas.releasePointerCapture?.(event.pointerId);
    } catch {
      // Ignore if capture was already released.
    }
    activePointerId = null;
    dragMode = null;
  }

  function onWheel(event) {
    if (!state.volume) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    state.zoom = Math.max(0.75, Math.min(4.0, state.zoom * factor));
    render();
  }

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });

  const resizeObserver =
    typeof ResizeObserver === "function" ? new ResizeObserver(() => render()) : null;
  resizeObserver?.observe(canvas);

  return {
    update(patch) {
      state = { ...state, ...patch };
      render();
    },
    setBusy(busy) {
      if (busy) cancelDrag();
    },
    cancelDrag,
    zoomIn() {
      state.zoom = Math.min(4.0, state.zoom * 1.2);
      render();
    },
    zoomOut() {
      state.zoom = Math.max(0.75, state.zoom / 1.2);
      render();
    },
    resetView() {
      state.zoom = 1;
      state.panX = 0;
      state.panY = 0;
      render();
    },
    render,
    destroy() {
      resizeObserver?.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
    },
  };
}

/**
 * Render an annotated multi-panel TMJ PNG strictly from a frozen analysis snapshot.
 */
export function renderSnapshotPngBytes(volume, analysis, { inputName = "", invert = false } = {}) {
  const bilateral = Boolean(analysis.right && analysis.left);
  const width = 1200;
  const headerH = 56;
  const axialH = 300;
  const obliqueH = bilateral ? 320 : 380;
  const height = headerH + axialH + obliqueH;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const palette = resolveThemeCanvasColors(document.documentElement);

  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);

  // Header strip
  ctx.fillStyle = palette.fg;
  ctx.font = "600 16px Inter, system-ui, sans-serif";
  ctx.fillText(`TMJ Joint Space — ${inputName}`, 14, 24);

  const summaryBits = [];
  if (analysis.right) {
    const r = analysis.right;
    const p = Number.isFinite(r.pullinger.linearRatioPct)
      ? `${r.pullinger.linearRatioPct >= 0 ? "+" : ""}${r.pullinger.linearRatioPct.toFixed(1)}%`
      : "—";
    summaryBits.push(
      `R: AJS ${r.spaces.ajs.distanceMm?.toFixed(2) ?? "—"} · SJS ${r.spaces.sjs.distanceMm?.toFixed(2) ?? "—"} · PJS ${r.spaces.pjs.distanceMm?.toFixed(2) ?? "—"} mm · Pullinger ${p}`,
    );
  }
  if (analysis.left) {
    const l = analysis.left;
    const p = Number.isFinite(l.pullinger.linearRatioPct)
      ? `${l.pullinger.linearRatioPct >= 0 ? "+" : ""}${l.pullinger.linearRatioPct.toFixed(1)}%`
      : "—";
    summaryBits.push(
      `L: AJS ${l.spaces.ajs.distanceMm?.toFixed(2) ?? "—"} · SJS ${l.spaces.sjs.distanceMm?.toFixed(2) ?? "—"} · PJS ${l.spaces.pjs.distanceMm?.toFixed(2) ?? "—"} mm · Pullinger ${p}`,
    );
  }
  ctx.fillStyle = palette.muted;
  ctx.font = "400 12px Inter, system-ui, sans-serif";
  ctx.fillText(summaryBits.join("   |   "), 14, 44);

  // Axial panel at frozen condyle Z
  const zVals = [];
  if (analysis.right) zVals.push(analysis.right.centerMm[2]);
  if (analysis.left) zVals.push(analysis.left.centerMm[2]);
  const meanZ = zVals.reduce((a, b) => a + b, 0) / Math.max(1, zVals.length);
  const [, , fk] = worldToVoxel(volume.invAffine, 0, 0, meanZ);
  const axialIndex = Math.max(0, Math.min(volume.dims[2] - 1, Math.round(fk)));
  const axialSlice = extractOrthoSlice(volume, "axial", axialIndex);
  const axialRect = { x: 0, y: headerH, w: width, h: axialH };
  const axialTransform = drawSliceInPanel(ctx, axialSlice, axialRect, {
    windowWidth: WINDOW_WIDTH,
    windowCenter: WINDOW_CENTER,
    invert,
    title: `Axial CBCT (z = ${meanZ.toFixed(1)} mm) — Condylar Long Axis`,
    colors: palette,
  });
  drawAxialOverlay(ctx, volume, axialTransform, axialRect, {
    rightCenterMm: analysis.right?.centerMm ?? null,
    rightAngleDeg: analysis.right?.horizontalAngleDeg ?? DEFAULT_RIGHT_ANGLE_DEG,
    leftCenterMm: analysis.left?.centerMm ?? null,
    leftAngleDeg: analysis.left?.horizontalAngleDeg ?? DEFAULT_LEFT_ANGLE_DEG,
    activeSide: analysis.right ? "right" : "left",
    sideMode: analysis.sideMode,
    palette,
  });

  // Oblique sagittal & coronal panels from frozen snapshot slices
  const obliquePanels = [];
  if (analysis.right) {
    obliquePanels.push({
      title: `Right Oblique Sagittal (${analysis.right.horizontalAngleDeg.toFixed(0)}°)`,
      plane: "sagittal",
      sideRes: analysis.right,
      slice: analysis.right.sagittal,
    });
    obliquePanels.push({
      title: `Right Oblique Coronal (${analysis.right.horizontalAngleDeg.toFixed(0)}°)`,
      plane: "coronal",
      sideRes: analysis.right,
      slice: analysis.right.coronal,
    });
  }
  if (analysis.left) {
    obliquePanels.push({
      title: `Left Oblique Sagittal (${analysis.left.horizontalAngleDeg.toFixed(0)}°)`,
      plane: "sagittal",
      sideRes: analysis.left,
      slice: analysis.left.sagittal,
    });
    obliquePanels.push({
      title: `Left Oblique Coronal (${analysis.left.horizontalAngleDeg.toFixed(0)}°)`,
      plane: "coronal",
      sideRes: analysis.left,
      slice: analysis.left.coronal,
    });
  }

  const colW = Math.floor(width / obliquePanels.length);
  obliquePanels.forEach((item, idx) => {
    const rect = {
      x: idx * colW,
      y: headerH + axialH,
      w: idx === obliquePanels.length - 1 ? width - idx * colW : colW,
      h: obliqueH,
    };
    const tr = drawSliceInPanel(ctx, item.slice, rect, {
      windowWidth: WINDOW_WIDTH,
      windowCenter: WINDOW_CENTER,
      invert,
      title: item.title,
      colors: palette,
    });
    drawObliqueSpaceOverlay(ctx, item.slice, tr, rect, {
      plane: item.plane,
      frame: item.sideRes.frame,
      spaces: item.sideRes.spaces,
      pullinger: item.plane === "sagittal" ? item.sideRes.pullinger : null,
      palette,
    });
  });

  return canvasToPngBytes(canvas);
}
