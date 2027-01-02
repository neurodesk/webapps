// Interactive theme-aware Canvas 2D viewer and annotated renderer for CBCT-to-Ceph,
// built on `@neurodesk/dental-core/mprViewer`.
// Renders:
// - Mid-sagittal preview slice when a CBCT volume is loaded prior to synthesis
// - Annotated synthesized cephalogram with orientation labels (P/A, S/I or R/L)
//   and calibrated 50 mm / 10 mm scale bar explicitly referenced to patient midsagittal plane
// - Raw unannotated DRR view
import { extractOrthoSlice } from "@neurodesk/dental-core/volume3d";
import {
  computeSliceTransform,
  createMprCanvasViewer,
  drawMprBadge,
  resolveThemeCanvasColors,
} from "@neurodesk/dental-core/mprViewer";

function drawMidsagittalScaleBar(ctx, synthesis, rect, transform, palette) {
  const pxPerMmOnCanvas = transform.scaleX / synthesis.midplaneMmPerPx;
  const bar50Px = 50 * pxPerMmOnCanvas;
  const bar10Px = 10 * pxPerMmOnCanvas;
  const maxAvail = Math.max(36, rect.w - 48);

  const use50 = bar50Px <= maxAvail && bar50Px >= 40;
  const barPx = use50 ? bar50Px : Math.min(maxAvail, Math.max(20, bar10Px));
  const stepCount = use50 ? 5 : 2;
  const tickLabel = use50
    ? "50 mm (10 mm ticks) · patient midsagittal plane"
    : "10 mm · patient midsagittal plane";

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
    const badgeOpts = {
      bgAlpha: 0.84,
      font: "600 12px Inter, system-ui, sans-serif",
      padX: 7,
      boxH: 20,
    };
    drawMprBadge(ctx, top, x + w * 0.5, y + 36, colors, { ...badgeOpts, align: "center" });
    drawMprBadge(ctx, bottom, x + w * 0.5, y + h - 20, colors, { ...badgeOpts, align: "center" });
    drawMprBadge(ctx, left, x + 12, midY, colors, { ...badgeOpts, align: "left" });
    drawMprBadge(ctx, right, x + w - 12, midY, colors, { ...badgeOpts, align: "right" });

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

export function createCbctCephViewer(canvas, callbacks = {}) {
  let previewSlice = null;
  let synthesis = null;
  let synthesisCanvas = null;

  const viewer = createMprCanvasViewer(canvas, {
    layout: "single",
    wheelMode: "zoom",
    panButtons: "primary-drag",
    perPanelPan: false,
    zoomRange: [0.4, 8],
    showCrosshairs: false,
    syncSlicesOnPick: false,
    minWidth: 1,
    minHeight: 1,
    getPanels: ({ volume, viewMode, w, h }) => {
      if (synthesis) {
        return [
          {
            id: "main",
            rect: { x: 0, y: 0, w, h },
            drawCustom: (ctx, { rect, palette, zoom, pan }) => {
              const transform = drawAnnotatedCephCanvas(ctx, synthesis, rect, {
                annotated: viewMode !== "raw",
                zoom,
                panX: pan[0],
                panY: pan[1],
                palette,
                imageBitmapCanvas: synthesisCanvas,
              });
              return {
                transform,
                slice: { width: synthesis.width, height: synthesis.height },
              };
            },
          },
        ];
      }
      if (previewSlice && volume) {
        return [
          {
            id: "main",
            rect: { x: 0, y: 0, w, h },
            slice: previewSlice,
            windowWidth: 2600,
            windowCenter: 450,
            title: `Mid-sagittal CBCT preview (${volume.dims.join("×")}) · Click Synthesize Cephalogram`,
          },
        ];
      }
      return [];
    },
    onHover: (hit) => {
      if (!synthesis || !callbacks.onHover || !hit.inBounds) return;
      const col = Math.round(hit.col);
      const row = Math.round(hit.row);
      if (col >= 0 && col < synthesis.width && row >= 0 && row < synthesis.height) {
        const val = synthesis.rawIntegral[row * synthesis.width + col];
        const xMm = (col - (synthesis.width - 1) * 0.5) * synthesis.midplaneMmPerPx;
        const yMm = ((synthesis.height - 1) * 0.5 - row) * synthesis.midplaneMmPerPx;
        callbacks.onHover({ col, row, xMm, yMm, value: val });
      }
    },
    onKeyDown: (event, api) => {
      if (!synthesis && !previewSlice) return true;
      if (event.key === "+" || event.key === "=") {
        api.zoomBy(1.2);
        event.preventDefault();
        return true;
      }
      if (event.key === "-" || event.key === "_") {
        api.zoomBy(1 / 1.2);
        event.preventDefault();
        return true;
      }
      if (event.key === "0") {
        api.resetView();
        event.preventDefault();
        return true;
      }
      const panStep = {
        ArrowLeft: [20, 0],
        ArrowRight: [-20, 0],
        ArrowUp: [0, 20],
        ArrowDown: [0, -20],
      }[event.key];
      if (panStep) {
        const [px, py] = api.getPan();
        api.setPan(px + panStep[0], py + panStep[1]);
        event.preventDefault();
        return true;
      }
      return false;
    },
  });

  return {
    ...viewer,
    setVolume(vol) {
      synthesis = null;
      synthesisCanvas = null;
      previewSlice = vol ? extractOrthoSlice(vol, "sagittal", Math.floor(vol.dims[0] / 2)) : null;
      viewer.setVolume(vol, { notify: false });
    },
    setSynthesis(nextSynthesis) {
      synthesis = nextSynthesis;
      synthesisCanvas = buildSynthesisCache(nextSynthesis);
      viewer.resetView();
    },
    setViewMode(nextMode) {
      viewer.setViewMode(nextMode === "raw" ? "raw" : "ceph");
    },
  };
}
