// Interactive 3-panel Canvas 2D TMJ MPR viewer (Axial + Oblique Sagittal + Oblique Coronal)
// and frozen-snapshot multi-panel PNG exporter, powered by `@neurodesk/dental-core/mprViewer`.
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
  createMprCanvasViewer,
  drawMprBadge,
  drawMprMarker,
  drawMprOrientationLabels,
  drawMprPolyline,
  drawSliceInPanel,
  renderMprSnapshotPng,
  worldToOrthoPanel,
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

function axialSlicePxToWorld(volume, col, row, axialIndex) {
  return voxelToWorld(volume.affine, col, volume.dims[1] - 1 - row, axialIndex);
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
  const toAxialCanvas = (ptMm) => {
    const p = worldToOrthoPanel(volume, "axial", ptMm);
    return transform.toCanvas(p.col, p.row);
  };

  const drawSide = (side, centerMm, angleDeg) => {
    if (!centerMm) return;
    if (sideMode === "right" && side !== "right") return;
    if (sideMode === "left" && side !== "left") return;

    const frame = computeCondylarFrame(centerMm, angleDeg, side);
    const isActive = side === activeSide;
    const axisColor = isActive ? palette.accent : palette.info;

    const [cx, cy] = toAxialCanvas(centerMm);
    const u1 = toAxialCanvas(add3(centerMm, scale3(frame.mediolateralAxis, -12)));
    const u2 = toAxialCanvas(add3(centerMm, scale3(frame.mediolateralAxis, 12)));
    const v1 = toAxialCanvas(add3(centerMm, scale3(frame.anteroposteriorAxis, -10)));
    const v2 = toAxialCanvas(add3(centerMm, scale3(frame.anteroposteriorAxis, 10)));

    ctx.save();
    ctx.beginPath();
    ctx.rect(panelRect.x + 1, panelRect.y + 1, panelRect.w - 2, panelRect.h - 2);
    ctx.clip();

    // Mediolateral condylar long axis (solid line, ±12 mm)
    drawMprPolyline(ctx, [u1, u2], axisColor, { lineWidth: isActive ? 2.2 : 1.5 });

    // Perpendicular oblique sagittal cut plane (dashed line, ±10 mm)
    drawMprPolyline(ctx, [v1, v2], palette.warn, {
      lineWidth: isActive ? 1.5 : 1.1,
      dash: [4, 3],
    });

    // Center marker & angle tag
    drawMprMarker(ctx, cx, cy, "", axisColor, palette, {
      active: isActive,
      radius: isActive ? 5 : 4,
    });
    const tag = `${side === "right" ? "R" : "L"} ${angleDeg.toFixed(0)}°`;
    drawMprBadge(ctx, tag, cx, Math.max(panelRect.y + 30, cy - 16), palette, {
      borderColor: axisColor,
      padX: 5,
      boxH: 16,
    });
    ctx.restore();
  };

  drawSide("right", rightCenterMm, rightAngleDeg);
  drawSide("left", leftCenterMm, leftAngleDeg);

  // Orientation markers derived from the RAS+ affine
  drawMprOrientationLabels(ctx, panelRect, deriveOrthoOrientationLabels(volume.affine, "axial"), palette, {
    topOffset: 28,
    bottomOffset: 10,
    sideOffset: 12,
  });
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
  drawMprPolyline(ctx, [[ccx - 8, ccy], [ccx + 8, ccy]], palette.muted, { lineWidth: 1, dash: [2, 3] });
  drawMprPolyline(ctx, [[ccx, ccy - 8], [ccx, ccy + 8]], palette.muted, { lineWidth: 1, dash: [2, 3] });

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

      drawMprPolyline(ctx, [[x1, y1], [x2, y2]], col, { lineWidth: 2.2 });

      for (const [hx, hy, endpoint] of [
        [x1, y1, "condylePointMm"],
        [x2, y2, "fossaPointMm"],
      ]) {
        drawMprMarker(ctx, hx, hy, "", col, palette, { radius: 4 });
        if (handlesOut) {
          handlesOut.push({ plane, key, endpoint, cx: hx, cy: hy, slice, transform });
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
      drawMprBadge(ctx, `${sp.shortLabel} ${valStr}`, lx, ly, palette, {
        borderColor: col,
        padX: 5,
        boxH: 16,
      });
    }
  }

  if (plane === "sagittal" && pullinger && Number.isFinite(pullinger.linearRatioPct)) {
    const sign = pullinger.linearRatioPct >= 0 ? "+" : "";
    const text = `Pullinger ${sign}${pullinger.linearRatioPct.toFixed(1)}%`;
    drawMprBadge(
      ctx,
      text,
      panelRect.x + panelRect.w - 8,
      panelRect.y + panelRect.h - 14,
      palette,
      { align: "right", borderColor: palette.accent, padX: 6, boxH: 16 },
    );
  }

  ctx.restore();

  // Orientation markers
  const labels = plane === "sagittal"
    ? { top: "S", bottom: "I", left: "P", right: "A" }
    : {
        top: "S",
        bottom: "I",
        left: frame.medialSign < 0 ? "M" : "L",
        right: frame.medialSign < 0 ? "L" : "M",
      };
  drawMprOrientationLabels(ctx, panelRect, labels, palette, {
    topOffset: 28,
    bottomOffset: 10,
    sideOffset: 12,
  });
}

function layoutTmjRects(w, h) {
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
  };

  let handles = [];
  let dragMode = null; // null | { kind: "axial" } | { kind: "handle", handle }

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

  function emitAxialPlacement(axialEntry, cx, cy) {
    const volume = state.volume;
    if (!volume || !axialEntry?.transform) return;
    const [col, row] = axialEntry.transform.toSlice(cx, cy);
    const clampedCol = Math.max(0, Math.min(volume.dims[0] - 1, col));
    const clampedRow = Math.max(0, Math.min(volume.dims[1] - 1, row));
    const worldMm = axialSlicePxToWorld(volume, clampedCol, clampedRow, axialEntry.slice.index);
    callbacks.onPlaceCenter?.(state.activeSide, worldMm);
  }

  const viewer = createMprCanvasViewer(canvas, {
    windowWidth: WINDOW_WIDTH,
    windowCenter: WINDOW_CENTER,
    zoomRange: [0.75, 4.0],
    wheelMode: "zoom",
    panButtons: "alt-or-aux",
    showCrosshairs: false,
    syncSlicesOnPick: false,
    minWidth: 240,
    minHeight: 300,
    isBusy: callbacks.isBusy,
    getPanels: ({ volume, w, h }) => {
      handles = [];
      if (!volume) return [];
      const rects = layoutTmjRects(w, h);
      const axialIdx = Math.max(0, Math.min(volume.dims[2] - 1, Math.round(state.axialIndex)));
      const axialZ = voxelToWorld(volume.affine, 0, 0, axialIdx)[2];

      const specs = [
        {
          id: "axial",
          plane: "axial",
          rect: rects.axial,
          sliceIndex: axialIdx,
          showCrosshair: false,
          title: `Axial · z = ${axialZ.toFixed(1)} mm (slice ${axialIdx + 1}/${volume.dims[2]})`,
          drawOverlay: (ctx, panel) =>
            drawAxialOverlay(ctx, volume, panel.transform, panel.rect, {
              rightCenterMm: state.rightCenterMm,
              rightAngleDeg: state.rightAngleDeg,
              leftCenterMm: state.leftCenterMm,
              leftAngleDeg: state.leftAngleDeg,
              activeSide: state.activeSide,
              sideMode: state.sideMode,
              palette: panel.palette,
            }),
        },
      ];

      const side = state.activeSide;
      const activeCenter = side === "right" ? state.rightCenterMm : state.leftCenterMm;
      const activeAngle = side === "right" ? state.rightAngleDeg : state.leftAngleDeg;
      const sideLabel = side === "right" ? "Right" : "Left";
      const sideAnalysis = state.analysis?.[side] ?? null;

      if (!activeCenter) {
        specs.push(
          {
            id: "sagittal",
            rect: rects.sagittal,
            placeholder: {
              title: `${sideLabel} Oblique Sagittal`,
              subtitle: `Click ${sideLabel.toLowerCase()} condyle on Axial slice`,
            },
          },
          {
            id: "coronal",
            rect: rects.coronal,
            placeholder: {
              title: `${sideLabel} Oblique Coronal`,
              subtitle: `Click ${sideLabel.toLowerCase()} condyle on Axial slice`,
            },
          },
        );
        return specs;
      }

      const oblique = sideAnalysis
        ? {
            frame: sideAnalysis.frame,
            sagittal: sideAnalysis.sagittal,
            coronal: sideAnalysis.coronal,
          }
        : extractTmjObliqueSlices(volume, {
            centerMm: activeCenter,
            horizontalAngleDeg: activeAngle,
            side,
          });

      specs.push(
        {
          id: "sagittal",
          rect: rects.sagittal,
          slice: oblique.sagittal,
          title: `${sideLabel} Oblique Sagittal (${activeAngle.toFixed(0)}° perp.)`,
          drawOverlay: (ctx, panel) =>
            drawObliqueSpaceOverlay(ctx, oblique.sagittal, panel.transform, panel.rect, {
              plane: "sagittal",
              frame: oblique.frame,
              spaces: sideAnalysis?.spaces ?? null,
              pullinger: sideAnalysis?.pullinger ?? null,
              palette: panel.palette,
              handlesOut: handles,
            }),
        },
        {
          id: "coronal",
          rect: rects.coronal,
          slice: oblique.coronal,
          title: `${sideLabel} Oblique Coronal (${activeAngle.toFixed(0)}° axis)`,
          drawOverlay: (ctx, panel) =>
            drawObliqueSpaceOverlay(ctx, oblique.coronal, panel.transform, panel.rect, {
              plane: "coronal",
              frame: oblique.frame,
              spaces: sideAnalysis?.spaces ?? null,
              pullinger: null,
              palette: panel.palette,
              handlesOut: handles,
            }),
        },
      );

      return specs;
    },
    onPointerDown: (hit, _api, event) => {
      if (!state.volume || event.button !== 0) return false;
      const handle = hitHandle(hit.cx, hit.cy);
      if (handle) {
        dragMode = { kind: "handle", handle };
        return true;
      }
      if (hit.id === "axial" && hit.transform) {
        dragMode = { kind: "axial" };
        emitAxialPlacement(hit, hit.cx, hit.cy);
        return true;
      }
      return false;
    },
    onPointerMove: (cx, cy, _event, api) => {
      if (!state.volume || !dragMode) return;
      if (dragMode.kind === "axial") {
        const axialEntry = api.getLayout().find((p) => p.id === "axial");
        emitAxialPlacement(axialEntry, cx, cy);
      } else if (dragMode.kind === "handle") {
        const h = dragMode.handle;
        const [col, row] = h.transform.toSlice(cx, cy);
        const clampedCol = Math.max(0, Math.min(h.slice.width - 1, col));
        const clampedRow = Math.max(0, Math.min(h.slice.height - 1, row));
        const worldMm = obliqueSlicePxToWorld(h.slice, clampedCol, clampedRow);
        callbacks.onMoveLandmark?.(state.activeSide, h.key, h.endpoint, worldMm);
      }
    },
    onPointerUp: () => {
      dragMode = null;
    },
    onHover: (hit) => {
      if (!state.volume || !hit.transform || !hit.slice) return;
      const [col, row] = [hit.col, hit.row];
      if (col < 0 || row < 0 || col > hit.slice.width - 1 || row > hit.slice.height - 1) return;
      const worldMm =
        hit.id === "axial"
          ? axialSlicePxToWorld(state.volume, col, row, hit.slice.index)
          : obliqueSlicePxToWorld(hit.slice, col, row);
      const hu = sampleVolumeWorld(state.volume, worldMm[0], worldMm[1], worldMm[2], -1000);
      callbacks.onHover?.({ panel: hit.id, worldMm, hu });
    },
  });

  return {
    update(patch) {
      const prevVol = state.volume;
      state = { ...state, ...patch };
      if (patch.volume !== undefined && patch.volume !== prevVol) {
        viewer.setVolume(patch.volume, { slices: { axial: state.axialIndex }, notify: false });
      }
      if (patch.invert !== undefined && Boolean(patch.invert) !== viewer.getWindowLevel().inverted) {
        viewer.setWindowLevel({ inverted: Boolean(patch.invert) });
        return;
      }
      viewer.render();
    },
    setBusy(busy) {
      if (busy) dragMode = null;
      viewer.setLocked(busy);
    },
    cancelDrag() {
      dragMode = null;
      viewer.cancelDrag();
    },
    zoomIn() {
      viewer.zoomBy(1.2);
    },
    zoomOut() {
      viewer.zoomBy(1 / 1.2);
    },
    resetView: viewer.resetView,
    render: viewer.render,
    destroy: viewer.destroy,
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

  return renderMprSnapshotPng(width, height, (ctx, { palette }) => {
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
      obliquePanels.push(
        {
          title: `Right Oblique Sagittal (${analysis.right.horizontalAngleDeg.toFixed(0)}°)`,
          plane: "sagittal",
          sideRes: analysis.right,
          slice: analysis.right.sagittal,
        },
        {
          title: `Right Oblique Coronal (${analysis.right.horizontalAngleDeg.toFixed(0)}°)`,
          plane: "coronal",
          sideRes: analysis.right,
          slice: analysis.right.coronal,
        },
      );
    }
    if (analysis.left) {
      obliquePanels.push(
        {
          title: `Left Oblique Sagittal (${analysis.left.horizontalAngleDeg.toFixed(0)}°)`,
          plane: "sagittal",
          sideRes: analysis.left,
          slice: analysis.left.sagittal,
        },
        {
          title: `Left Oblique Coronal (${analysis.left.horizontalAngleDeg.toFixed(0)}°)`,
          plane: "coronal",
          sideRes: analysis.left,
          slice: analysis.left.coronal,
        },
      );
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
  });
}
