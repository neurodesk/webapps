// Theme-aware Canvas 2D multiplanar renderer (Axial + Perpendicular Buccal-Lingual Cross-Section),
// interactive viewer wrapper, and frozen-snapshot PNG export renderer for Implant Site Planner,
// built on `@neurodesk/dental-core/mprViewer`.
import {
  createMprCanvasViewer,
  drawMprBadge,
  drawMprOrientationLabels,
  drawMprScaleBar,
  drawSliceInPanel,
  layoutMprPanels,
  renderMprSnapshotPng,
  worldToOrthoPanel,
} from "@neurodesk/dental-core/mprViewer";
import {
  add3,
  deriveOrthoOrientationLabels,
  dot3,
  scale3,
  sub3,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function projectWorldToAxial(volumeMeta, ptMm) {
  const [fi, fj, fk] = worldToVoxel(volumeMeta.invAffine, ptMm[0], ptMm[1], ptMm[2]);
  return {
    col: fi,
    row: volumeMeta.dims[1] - 1 - fj,
    sliceIndex: fk,
  };
}

export function axialSliceToWorld(volumeMeta, col, row, sliceIndex) {
  const jVox = volumeMeta.dims[1] - 1 - row;
  return voxelToWorld(volumeMeta.affine, col, jVox, sliceIndex);
}

export function projectWorldToCrossSection(crossSection, ptMm) {
  const rel = sub3(ptMm, crossSection.centerMm);
  const du = dot3(rel, crossSection.uAxisMm);
  const dv = dot3(rel, crossSection.vAxisMm);
  const dn = dot3(rel, crossSection.nAxisMm);
  const halfW = (crossSection.width - 1) * 0.5;
  const halfH = (crossSection.height - 1) * 0.5;
  return {
    col: halfW + du / crossSection.stepMm,
    row: halfH + dv / crossSection.stepMm,
    outOfPlaneMm: dn,
  };
}

export function crossSectionSliceToWorld(crossSection, col, row) {
  const halfW = (crossSection.width - 1) * 0.5;
  const halfH = (crossSection.height - 1) * 0.5;
  const du = (col - halfW) * crossSection.stepMm;
  const dv = (row - halfH) * crossSection.stepMm;
  return add3(
    add3(crossSection.centerMm, scale3(crossSection.uAxisMm, du)),
    scale3(crossSection.vAxisMm, dv),
  );
}

function statusStrokeColor(status, palette) {
  if (status === "violation") return palette.danger;
  if (status === "caution") return palette.warn;
  if (status === "adequate") return palette.accent;
  return palette.info;
}

function drawAxialOverlays(ctx, panelRect, transform, state, palette) {
  const { volumeMeta, axialSlice, crestMm, hazardMm, frame, pose, clearance } = state;
  ctx.save();
  ctx.beginPath();
  ctx.rect(panelRect.x + 1, panelRect.y + 1, panelRect.w - 2, panelRect.h - 2);
  ctx.clip();

  // Orientation letters derived from the RAS+ affine
  const orient = deriveOrthoOrientationLabels(volumeMeta.affine, "axial");
  drawMprOrientationLabels(ctx, panelRect, orient, palette, { topOffset: 34, bottomOffset: 10 });

  // Buccal-lingual cross-section cut plane line
  if (crestMm && frame) {
    const pLing = add3(crestMm, scale3(frame.buccalDir, -16));
    const pBucc = add3(crestMm, scale3(frame.buccalDir, 16));
    const sLing = worldToOrthoPanel(volumeMeta, "axial", pLing);
    const sBucc = worldToOrthoPanel(volumeMeta, "axial", pBucc);
    const [cx0, cy0] = transform.toCanvas(sLing.col, sLing.row);
    const [cx1, cy1] = transform.toCanvas(sBucc.col, sBucc.row);

    ctx.strokeStyle = palette.info;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(cx0, cy0);
    ctx.lineTo(cx1, cy1);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = palette.info;
    ctx.font = "600 10px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("B", cx1, cy1 - 5);
    ctx.fillText("L", cx0, cy0 - 5);
  }

  // Virtual implant axial footprint
  if (pose) {
    const cProj = worldToOrthoPanel(volumeMeta, "axial", pose.platformMm);
    const [ix, iy] = transform.toCanvas(cProj.col, cProj.row);
    const rx = (pose.coronalRadiusMm / volumeMeta.spacing[0]) * transform.scaleX;
    const ry = (pose.coronalRadiusMm / volumeMeta.spacing[1]) * transform.scaleY;
    const stroke = statusStrokeColor(clearance?.status, palette);

    ctx.strokeStyle = stroke;
    ctx.fillStyle = stroke;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 0.25;
    ctx.beginPath();
    ctx.ellipse(ix, iy, Math.max(2, rx), Math.max(2, ry), 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.stroke();
  }

  // Crest entry marker
  if (crestMm) {
    const p = worldToOrthoPanel(volumeMeta, "axial", crestMm, { axial: axialSlice.index });
    const [x, y] = transform.toCanvas(p.col, p.row);
    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.moveTo(x - 8, y);
    ctx.lineTo(x + 8, y);
    ctx.moveTo(x, y - 8);
    ctx.lineTo(x, y + 8);
    ctx.stroke();
    const label = p.deltaVox > 1.5 ? `Crest (Δz ${p.deltaMm.toFixed(1)}mm)` : "Crest";
    drawMprBadge(ctx, label, x + 9, y - 9, palette, {
      align: "left",
      bgAlpha: 0.88,
      fgColor: palette.accent,
      padX: 5,
    });
  }

  // Hazard landmark marker
  if (hazardMm) {
    const p = worldToOrthoPanel(volumeMeta, "axial", hazardMm);
    const [x, y] = transform.toCanvas(p.col, p.row);
    const col = clearance?.status === "violation" ? palette.danger : palette.warn;
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, y - 6);
    ctx.lineTo(x + 6, y);
    ctx.lineTo(x, y + 6);
    ctx.lineTo(x - 6, y);
    ctx.closePath();
    ctx.globalAlpha = 0.35;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.stroke();
    drawMprBadge(ctx, "Canal Wall / Sinus", x + 9, y + 9, palette, {
      align: "left",
      bgAlpha: 0.88,
      fgColor: col,
      padX: 5,
    });
  }

  drawMprScaleBar(ctx, panelRect, transform.scaleX / volumeMeta.spacing[0], palette, { barMm: 10 });
  ctx.restore();
}

function drawCrossSectionOverlays(ctx, panelRect, transform, state, palette) {
  const { crossSection, crestMm, hazardMm, pose, ridge, clearance } = state;
  ctx.save();
  ctx.beginPath();
  ctx.rect(panelRect.x + 1, panelRect.y + 1, panelRect.w - 2, panelRect.h - 2);
  ctx.clip();

  // Orientation letters: Left = Lingual/Palatal, Right = Buccal, Top = Superior, Bottom = Inferior
  drawMprOrientationLabels(
    ctx,
    panelRect,
    { left: "Lingual", right: "Buccal", top: "Sup", bottom: "Inf" },
    palette,
    { topOffset: 34, bottomOffset: 10 },
  );

  const toPt = (worldMm) => {
    const proj = projectWorldToCrossSection(crossSection, worldMm);
    return transform.toCanvas(proj.col, proj.row);
  };

  // Ridge width measurement bars at 1, 3, and 5 mm apical to crest
  if (ridge?.profiles && state.frame) {
    ctx.strokeStyle = palette.info;
    ctx.lineWidth = 1.25;
    ctx.font = "600 10px Inter, system-ui, sans-serif";
    for (const prof of ridge.profiles) {
      if (!prof.valid) continue;
      const pL = add3(prof.centerMm, scale3(state.frame.buccalDir, prof.lingualEdgeMm));
      const pB = add3(prof.centerMm, scale3(state.frame.buccalDir, prof.buccalEdgeMm));
      const [lx, ly] = toPt(pL);
      const [bx, by] = toPt(pB);
      ctx.beginPath();
      ctx.moveTo(lx, ly);
      ctx.lineTo(bx, by);
      ctx.moveTo(lx, ly - 3);
      ctx.lineTo(lx, ly + 3);
      ctx.moveTo(bx, by - 3);
      ctx.lineTo(bx, by + 3);
      ctx.stroke();
      ctx.fillStyle = palette.info;
      ctx.textAlign = "left";
      ctx.fillText(`${prof.widthMm.toFixed(1)}mm`, bx + 5, by + 3);
    }
  }

  // Virtual tapered implant trapezoid + centerline
  if (pose) {
    const pCorB = add3(pose.platformMm, scale3(pose.buccalPerp, pose.coronalRadiusMm));
    const pCorL = add3(pose.platformMm, scale3(pose.buccalPerp, -pose.coronalRadiusMm));
    const pApiB = add3(pose.apexMm, scale3(pose.buccalPerp, pose.apicalRadiusMm));
    const pApiL = add3(pose.apexMm, scale3(pose.buccalPerp, -pose.apicalRadiusMm));
    const c0 = toPt(pCorL);
    const c1 = toPt(pCorB);
    const c2 = toPt(pApiB);
    const c3 = toPt(pApiL);
    const stroke = statusStrokeColor(clearance?.status, palette);

    ctx.fillStyle = stroke;
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 0.24;
    ctx.beginPath();
    ctx.moveTo(c0[0], c0[1]);
    ctx.lineTo(c1[0], c1[1]);
    ctx.lineTo(c2[0], c2[1]);
    ctx.lineTo(c3[0], c3[1]);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.stroke();

    // Implant centerline
    const [pTopX, pTopY] = toPt(pose.platformMm);
    const [pBotX, pBotY] = toPt(pose.apexMm);
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(pTopX, pTopY);
    ctx.lineTo(pBotX, pBotY);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Crest entry point
  if (crestMm) {
    const [cx, cy] = toPt(crestMm);
    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
    ctx.stroke();
    drawMprBadge(ctx, "Crest", cx + 8, cy - 11, palette, {
      align: "left",
      bgAlpha: 0.88,
      fgColor: palette.accent,
      padX: 5,
    });
  }

  // Hazard landmark + exact 3D clearance segment
  if (hazardMm) {
    const [hx, hy] = toPt(hazardMm);
    const col = statusStrokeColor(clearance?.status || "caution", palette);

    if (clearance?.closestImplantPointMm) {
      const [ix, iy] = toPt(clearance.closestImplantPointMm);
      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(ix, iy);
      ctx.lineTo(hx, hy);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(hx, hy - 6);
    ctx.lineTo(hx + 6, hy);
    ctx.lineTo(hx, hy + 6);
    ctx.lineTo(hx - 6, hy);
    ctx.closePath();
    ctx.globalAlpha = 0.35;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.stroke();

    const clearanceLabel = clearance
      ? `${clearance.clearanceMm.toFixed(2)} mm (${clearance.statusLabel})`
      : "Superior Canal Wall / Sinus Floor";
    drawMprBadge(ctx, clearanceLabel, hx + 9, hy + 9, palette, {
      align: "left",
      bgAlpha: 0.88,
      fgColor: col,
      padX: 5,
    });
  }

  drawMprScaleBar(ctx, panelRect, transform.scaleX / crossSection.stepMm, palette, { barMm: 10 });
  ctx.restore();
}

function worldPointFromHit(hit, state) {
  if (!state?.volumeMeta || !hit?.inBounds || !hit.slice) return null;
  const col = clamp(hit.col, 0, hit.slice.width - 1);
  const row = clamp(hit.row, 0, hit.slice.height - 1);
  if (hit.id === "axial") {
    return axialSliceToWorld(state.volumeMeta, col, row, hit.slice.index);
  }
  if (hit.id === "cross-section") {
    return crossSectionSliceToWorld(hit.slice, col, row);
  }
  return null;
}

/**
 * Interactive 2-panel CBCT implant planning canvas viewer (Axial + Buccal-Lingual Cross-Section),
 * supporting single/dual view modes, crest/hazard placement, pan/zoom/pinch, and axial wheel scrolling.
 */
export function createImplantPlannerViewer(
  canvas,
  {
    getState,
    getClickMode,
    isBusy,
    onPickWorldMm,
    onHoverWorldMm,
    onHoverLeave,
    onAxialSliceChange,
  } = {},
) {
  let panDrag = null;

  const viewer = createMprCanvasViewer(canvas, {
    layout: "two-col",
    wheelMode: "slice",
    panButtons: "shift-or-aux",
    perPanelPan: false,
    zoomRange: [0.5, 6],
    showCrosshairs: false,
    syncSlicesOnPick: false,
    minWidth: 320,
    minHeight: 260,
    isBusy,
    getPanels: ({ viewMode, w, h }) => {
      const state = getState?.();
      if (!state?.axialSlice || !state?.volumeMeta) return [];

      const axialWorldZ = voxelToWorld(state.volumeMeta.affine, 0, 0, state.axialSlice.index)[2];
      const axialTitle = `Axial · Z = ${axialWorldZ.toFixed(1)} mm (slice ${state.axialSlice.index + 1}/${state.volumeMeta.dims[2]})`;
      const xsTitle = state.crestMm
        ? `Buccal–Lingual Cross-Section · FDI #${state.toothFdi}`
        : "Buccal–Lingual Cross-Section (place crest on Axial)";

      const axialPanel = (rect) => ({
        id: "axial",
        plane: "axial",
        slice: state.axialSlice,
        sliceIndex: state.axialSlice.index,
        rect,
        showCrosshair: false,
        title: axialTitle,
        drawOverlay: (ctx, panel) => drawAxialOverlays(ctx, panel.rect, panel.transform, state, panel.palette),
      });

      const xsPanel = (rect) =>
        state.crossSection
          ? {
              id: "cross-section",
              slice: state.crossSection,
              rect,
              title: xsTitle,
              drawOverlay: (ctx, panel) =>
                drawCrossSectionOverlays(ctx, panel.rect, panel.transform, state, panel.palette),
            }
          : {
              id: "cross-section",
              rect,
              placeholder: {
                title: xsTitle,
                subtitle: "Click Axial slice to place Crest Entry point",
              },
            };

      if (viewMode === "axial") {
        return [axialPanel({ x: 0, y: 0, w, h })];
      }
      if (viewMode === "cross-section" && state.crossSection) {
        return [xsPanel({ x: 0, y: 0, w, h })];
      }
      const rects = layoutMprPanels(w, h, "two-col");
      return [axialPanel(rects.left), xsPanel(rects.right)];
    },
    onPointerDown: (hit, api, event) => {
      if (event.button !== 0 || getClickMode?.() !== "pan") return false;
      const [origX, origY] = api.getPan();
      panDrag = { startX: hit.cx, startY: hit.cy, origX, origY };
      return true;
    },
    onPointerMove: (cx, cy, _event, api) => {
      if (!panDrag) return;
      api.setPan(
        panDrag.origX + (cx - panDrag.startX),
        panDrag.origY + (cy - panDrag.startY),
      );
    },
    onPointerUp: () => {
      panDrag = null;
    },
    onPick: (hit) => {
      if (getClickMode?.() === "pan") return;
      const worldMm = worldPointFromHit(hit, getState?.());
      if (worldMm) onPickWorldMm?.({ panelId: hit.id, worldMm });
    },
    onHover: (hit) => {
      const worldMm = worldPointFromHit(hit, getState?.());
      if (worldMm) onHoverWorldMm?.({ panelId: hit.id, worldMm });
    },
    onSliceChange: (nextSlices) => {
      onAxialSliceChange?.(nextSlices.axial);
    },
  });

  const handlePointerLeave = () => {
    panDrag = null;
    onHoverLeave?.();
  };
  canvas.addEventListener("pointerleave", handlePointerLeave);

  return {
    ...viewer,
    destroy() {
      canvas.removeEventListener("pointerleave", handlePointerLeave);
      viewer.destroy();
    },
  };
}

/**
 * Render a frozen implant plan snapshot onto a dedicated offscreen canvas and encode as PNG bytes.
 * Never reads live mutable application state.
 */
export function renderSnapshotPngBytes(
  planSnapshot,
  { windowWidth = 2200, windowCenter = 400, colors = null } = {},
) {
  return renderMprSnapshotPng(1024, 560, (ctx, { width, height, palette: themePalette }) => {
    const palette = colors || themePalette;
    const headerH = 44;

    if (colors) {
      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, width, height);
    }

    // Header strip with frozen summary metrics
    const { summary } = planSnapshot;
    const clrText =
      summary.clearanceMm !== null
        ? `3D Wall Clearance ${summary.clearanceMm.toFixed(2)} mm (${summary.clearanceLabel || summary.clearanceStatus})`
        : "Wall point not marked";
    const headerLine = `Implant Plan · FDI #${summary.toothFdi} (${summary.diameterMm.toFixed(1)}×${summary.lengthMm.toFixed(1)} mm) · Ridge W(1/3/5mm): ${summary.width1Mm.toFixed(1)}/${summary.width3Mm.toFixed(1)}/${summary.width5Mm.toFixed(1)} mm · ${clrText}`;

    ctx.fillStyle = palette.fg;
    ctx.font = "600 13px Inter, system-ui, sans-serif";
    ctx.fillText(headerLine, 12, 20);
    ctx.fillStyle = palette.muted;
    ctx.font = "400 11px Inter, system-ui, sans-serif";
    ctx.fillText(
      "Geometric CBCT distance to marked wall point only (scanner ±Z vertical, RAS mm STL); relative CBCT grey values; not a surgical guide.",
      12,
      36,
    );

    const panels = layoutMprPanels(width, height - headerH, "two-col");
    const leftRect = { ...panels.left, y: panels.left.y + headerH };
    const rightRect = { ...panels.right, y: panels.right.y + headerH };

    const axialZ = voxelToWorld(planSnapshot.volumeMeta.affine, 0, 0, planSnapshot.slices.axial.index)[2];
    const state = {
      volumeMeta: planSnapshot.volumeMeta,
      axialSlice: planSnapshot.slices.axial,
      crossSection: planSnapshot.slices.crossSection,
      crestMm: planSnapshot.pose.crestMm,
      hazardMm: planSnapshot.clearance?.hazardMm ?? null,
      frame: planSnapshot.frame,
      pose: planSnapshot.pose,
      ridge: planSnapshot.ridge,
      clearance: planSnapshot.clearance,
      toothFdi: planSnapshot.tooth.fdi,
    };

    const trAxial = drawSliceInPanel(ctx, state.axialSlice, leftRect, {
      windowWidth,
      windowCenter,
      title: `Axial · Z = ${axialZ.toFixed(1)} mm`,
      colors: palette,
    });
    drawAxialOverlays(ctx, leftRect, trAxial, state, palette);

    const trXs = drawSliceInPanel(ctx, state.crossSection, rightRect, {
      windowWidth,
      windowCenter,
      title: `Buccal–Lingual Cross-Section · FDI #${planSnapshot.tooth.fdi}`,
      colors: palette,
    });
    drawCrossSectionOverlays(ctx, rightRect, trXs, state, palette);
  });
}
