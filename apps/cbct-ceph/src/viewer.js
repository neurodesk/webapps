// Interactive theme-aware Canvas 2D viewer and annotated renderer for CBCT-to-Ceph.
// Renders:
// - Mid-sagittal preview slice when a CBCT volume is loaded prior to synthesis
// - Annotated synthesized cephalogram with orientation labels (P/A, S/I or R/L)
//   and calibrated 50 mm / 10 mm scale bar explicitly referenced to patient midsagittal plane
// - Raw unannotated DRR view
import { extractOrthoSlice } from "@neurodesk/dental-core/volume3d";
import {
  computeSliceTransform,
  drawSliceInPanel,
  resolveThemeCanvasColors,
} from "@neurodesk/dental-core/mprViewer";

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function drawBadge(ctx, text, x, y, align, palette) {
  ctx.save();
  ctx.font = "600 12px Inter, system-ui, sans-serif";
  const metrics = ctx.measureText(text);
  const padX = 7;
  const boxH = 20;
  const boxW = Math.ceil(metrics.width) + padX * 2;
  let rx = x;
  if (align === "center") rx = x - boxW * 0.5;
  else if (align === "right") rx = x - boxW;
  const ry = y - boxH * 0.5;

  ctx.fillStyle = palette.bg;
  ctx.globalAlpha = 0.84;
  ctx.fillRect(rx, ry, boxW, boxH);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(rx + 0.5, ry + 0.5, boxW - 1, boxH - 1);

  ctx.fillStyle = palette.fg;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, rx + boxW * 0.5, y);
  ctx.restore();
}

function drawMidsagittalScaleBar(ctx, synthesis, rect, transform, palette) {
  const pxPerMmOnCanvas = transform.scaleX / synthesis.midplaneMmPerPx;
  const bar50Px = 50 * pxPerMmOnCanvas;
  const bar10Px = 10 * pxPerMmOnCanvas;
  const maxAvail = Math.max(36, rect.w - 48);

  const use50 = bar50Px <= maxAvail && bar50Px >= 40;
  const barMm = use50 ? 50 : 10;
  const barPx = use50 ? bar50Px : Math.min(maxAvail, Math.max(20, bar10Px));
  const stepCount = use50 ? 5 : 2;
  const tickLabel = use50 ? "50 mm (10 mm ticks) · patient midsagittal plane" : "10 mm · patient midsagittal plane";

  ctx.save();
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  const labelW = Math.ceil(ctx.measureText(tickLabel).width);
  const boxW = Math.max(barPx, labelW) + 20;
  const boxH = 38;
  const bx = rect.x + 12;
  const by = rect.y + rect.h - boxH - 10;

  ctx.fillStyle = palette.bg;
  ctx.globalAlpha = 0.86;
  ctx.fillRect(bx, by, boxW, boxH);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(bx + 0.5, by + 0.5, boxW - 1, boxH - 1);

  const x0 = bx + 10;
  const yBar = by + 16;

  ctx.strokeStyle = palette.accent;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x0, yBar);
  ctx.lineTo(x0 + barPx, yBar);
  ctx.stroke();

  for (let i = 0; i <= stepCount; i++) {
    const tx = x0 + (i / stepCount) * barPx;
    const isEnd = i === 0 || i === stepCount;
    const tickH = isEnd ? 6 : 4;
    ctx.beginPath();
    ctx.moveTo(tx, yBar - tickH);
    ctx.lineTo(tx, yBar + (isEnd ? 4 : 2));
    ctx.stroke();
  }

  ctx.fillStyle = palette.fg;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(tickLabel, x0, by + 22);
  ctx.restore();
}

/**
 * Draw a synthesized cephalogram onto a Canvas 2D context inside `rect`.
 * Used both by the live interactive viewer and the frozen-snapshot PNG exporter.
 */
export function drawAnnotatedCephCanvas(
  ctx,
  synthesis,
  rect,
  {
    annotated = true,
    zoom = 1,
    panX = 0,
    panY = 0,
    palette = null,
    imageBitmapCanvas = null,
  } = {},
) {
  const colors = palette || resolveThemeCanvasColors(ctx.canvas);
  const { x, y, w, h } = rect;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  ctx.fillStyle = colors.bg;
  ctx.fillRect(x, y, w, h);

  const pad = annotated ? 32 : 12;
  const transform = computeSliceTransform(w, h, synthesis.width, synthesis.height, {
    spacingX: synthesis.detectorMmPerPx,
    spacingY: synthesis.detectorMmPerPx,
    zoom,
    panX,
    panY,
    pad,
  });

  let srcCanvas = imageBitmapCanvas;
  if (!srcCanvas && (typeof document !== "undefined" || typeof OffscreenCanvas !== "undefined")) {
    srcCanvas =
      typeof document !== "undefined"
        ? document.createElement("canvas")
        : new OffscreenCanvas(synthesis.width, synthesis.height);
    srcCanvas.width = synthesis.width;
    srcCanvas.height = synthesis.height;
    const sctx = srcCanvas.getContext("2d");
    const imgData = sctx.createImageData(synthesis.width, synthesis.height);
    imgData.data.set(synthesis.rgba);
    sctx.putImageData(imgData, 0, 0);
  }

  if (srcCanvas) {
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(srcCanvas, x + transform.ox, y + transform.oy, transform.drawW, transform.drawH);
  }

  if (annotated) {
    const magText =
      synthesis.geometry === "perspective"
        ? `Perspective ${synthesis.magnificationFactor.toFixed(4)}×`
        : "Orthogonal 1.0000×";
    const headerText = `${synthesis.viewLabel} · ${magText} · ${synthesis.mode.toUpperCase()} · ${synthesis.midplaneMmPerPx.toFixed(3)} mm/px (midsagittal)`;
    ctx.fillStyle = colors.bg;
    ctx.globalAlpha = 0.82;
    ctx.fillRect(x, y, w, 24);
    ctx.globalAlpha = 1;
    ctx.fillStyle = colors.fg;
    ctx.font = "600 12px Inter, system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(headerText, x + 10, y + 12);

    const { left, right, top, bottom } = synthesis.orientationLabels;
    const midY = y + Math.max(46, Math.min(h - 62, h * 0.5));
    drawBadge(ctx, top, x + w * 0.5, y + 36, "center", colors);
    drawBadge(ctx, bottom, x + w * 0.5, y + h - 20, "center", colors);
    drawBadge(ctx, left, x + 12, midY, "left", colors);
    drawBadge(ctx, right, x + w - 12, midY, "right", colors);

    drawMidsagittalScaleBar(ctx, synthesis, rect, transform, colors);
  }

  ctx.restore();
  return {
    ...transform,
    toCanvas(col, row) {
      return [
        x + transform.ox + (col + 0.5) * transform.scaleX,
        y + transform.oy + (row + 0.5) * transform.scaleY,
      ];
    },
    toSlice(cx, cy) {
      return [(cx - x - transform.ox) / transform.scaleX - 0.5, (cy - y - transform.oy) / transform.scaleY - 0.5];
    },
  };
}

export function createCbctCephViewer(canvas, callbacks = {}) {
  const ctx = canvas.getContext("2d");

  let volume = null;
  let previewSlice = null;
  let synthesis = null;
  let synthesisCanvas = null;
  let viewMode = "ceph"; // "ceph" | "raw"
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let locked = false;
  let lastTransform = null;

  // Pointer & pinch tracking
  const activePointers = new Map();
  let dragStart = null;
  let pinchStart = null;

  function ensureCanvasSize() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    return { w: rect.width || 1, h: rect.height || 1, dpr };
  }

  function buildSynthesisCache(synth) {
    if (!synth || typeof document === "undefined") return null;
    const tmp = document.createElement("canvas");
    tmp.width = synth.width;
    tmp.height = synth.height;
    const tctx = tmp.getContext("2d");
    const imgData = tctx.createImageData(synth.width, synth.height);
    imgData.data.set(synth.rgba);
    tctx.putImageData(imgData, 0, 0);
    return tmp;
  }

  function render() {
    const { w, h, dpr } = ensureCanvasSize();
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const palette = resolveThemeCanvasColors(canvas);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);

    if (synthesis) {
      lastTransform = drawAnnotatedCephCanvas(ctx, synthesis, { x: 0, y: 0, w, h }, {
        annotated: viewMode !== "raw",
        zoom,
        panX,
        panY,
        palette,
        imageBitmapCanvas: synthesisCanvas,
      });
    } else if (previewSlice) {
      lastTransform = drawSliceInPanel(ctx, previewSlice, { x: 0, y: 0, w, h }, {
        windowWidth: 2600,
        windowCenter: 450,
        zoom,
        panX,
        panY,
        title: `Mid-sagittal CBCT preview (${volume.dims.join("×")}) · Click Synthesize Cephalogram`,
        colors: palette,
      });
    } else {
      lastTransform = null;
    }

    ctx.restore();
  }

  function getCanvasCoords(event) {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  function onPointerDown(event) {
    if (locked || (!synthesis && !previewSlice)) return;
    canvas.setPointerCapture?.(event.pointerId);
    const [cx, cy] = getCanvasCoords(event);
    activePointers.set(event.pointerId, { x: cx, y: cy });

    if (activePointers.size === 1) {
      dragStart = { x: cx, y: cy, panX, panY };
      pinchStart = null;
    } else if (activePointers.size === 2) {
      const pts = [...activePointers.values()];
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      pinchStart = { dist: Math.max(1, dist), zoom };
      dragStart = null;
    }
  }

  function onPointerMove(event) {
    const [cx, cy] = getCanvasCoords(event);
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { x: cx, y: cy });
    }

    if (!locked && activePointers.size === 2 && pinchStart) {
      const pts = [...activePointers.values()];
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      zoom = clamp(pinchStart.zoom * (dist / pinchStart.dist), 0.4, 8);
      render();
      return;
    }

    if (!locked && activePointers.size === 1 && dragStart) {
      panX = dragStart.panX + (cx - dragStart.x);
      panY = dragStart.panY + (cy - dragStart.y);
      render();
      return;
    }

    if (synthesis && lastTransform && callbacks.onHover) {
      const [colF, rowF] = lastTransform.toSlice(cx, cy);
      const col = Math.round(colF);
      const row = Math.round(rowF);
      if (col >= 0 && col < synthesis.width && row >= 0 && row < synthesis.height) {
        const val = synthesis.rawIntegral[row * synthesis.width + col];
        const xMm = (col - (synthesis.width - 1) * 0.5) * synthesis.midplaneMmPerPx;
        const yMm = ((synthesis.height - 1) * 0.5 - row) * synthesis.midplaneMmPerPx;
        callbacks.onHover({ col, row, xMm, yMm, value: val });
      }
    }
  }

  function onPointerUp(event) {
    activePointers.delete(event.pointerId);
    if (activePointers.size < 2) pinchStart = null;
    if (activePointers.size === 0) dragStart = null;
  }

  function onWheel(event) {
    if (locked || (!synthesis && !previewSlice)) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    zoom = clamp(zoom * factor, 0.4, 8);
    render();
  }

  function onKeyDown(event) {
    if (locked || (!synthesis && !previewSlice)) return;
    if (event.key === "+" || event.key === "=") {
      zoom = clamp(zoom * 1.2, 0.4, 8);
      render();
      event.preventDefault();
    } else if (event.key === "-" || event.key === "_") {
      zoom = clamp(zoom / 1.2, 0.4, 8);
      render();
      event.preventDefault();
    } else if (event.key === "0") {
      zoom = 1;
      panX = 0;
      panY = 0;
      render();
      event.preventDefault();
    } else if (event.key === "ArrowLeft") {
      panX += 20;
      render();
      event.preventDefault();
    } else if (event.key === "ArrowRight") {
      panX -= 20;
      render();
      event.preventDefault();
    } else if (event.key === "ArrowUp") {
      panY += 20;
      render();
      event.preventDefault();
    } else if (event.key === "ArrowDown") {
      panY -= 20;
      render();
      event.preventDefault();
    }
  }

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("keydown", onKeyDown);

  const resizeObserver = new ResizeObserver(() => render());
  resizeObserver.observe(canvas);

  const themeObserver = new MutationObserver(() => render());
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-neurodesk-theme", "data-theme", "class"],
  });

  return {
    setVolume(vol) {
      volume = vol;
      synthesis = null;
      synthesisCanvas = null;
      zoom = 1;
      panX = 0;
      panY = 0;
      previewSlice = vol ? extractOrthoSlice(vol, "sagittal", Math.floor(vol.dims[0] / 2)) : null;
      render();
    },
    setSynthesis(nextSynthesis) {
      synthesis = nextSynthesis;
      synthesisCanvas = buildSynthesisCache(nextSynthesis);
      zoom = 1;
      panX = 0;
      panY = 0;
      render();
    },
    setViewMode(nextMode) {
      viewMode = nextMode === "raw" ? "raw" : "ceph";
      render();
    },
    setLocked(nextLocked) {
      locked = Boolean(nextLocked);
    },
    zoomBy(factor) {
      zoom = clamp(zoom * factor, 0.4, 8);
      render();
    },
    resetView() {
      zoom = 1;
      panX = 0;
      panY = 0;
      render();
    },
    render,
    destroy() {
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("keydown", onKeyDown);
      resizeObserver.disconnect();
      themeObserver.disconnect();
    },
  };
}
