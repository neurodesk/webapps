// Theme-aware Canvas 2D multiplanar renderer (Axial + Perpendicular Buccal-Lingual Cross-Section)
// and frozen-snapshot PNG export renderer for Implant Site Planner.
import {
  drawSliceInPanel,
  encodeRgbaToPng,
  resolveThemeCanvasColors,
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

function drawBadge(ctx, x, y, text, bgColor, fgColor) {
  ctx.save();
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  const padX = 5;
  const metrics = ctx.measureText(text);
  const w = metrics.width + padX * 2;
  const h = 18;
  ctx.fillStyle = bgColor;
  ctx.globalAlpha = 0.88;
  ctx.fillRect(x, y - h + 4, w, h);
  ctx.globalAlpha = 1;
  ctx.fillStyle = fgColor;
  ctx.fillText(text, x + padX, y);
  ctx.restore();
}

function drawScaleBar(ctx, panelRect, pxPerMm, palette) {
  if (!Number.isFinite(pxPerMm) || pxPerMm <= 0) return;
  const barMm = 10;
  const barPx = barMm * pxPerMm;
  if (barPx < 14 || barPx > panelRect.w * 0.5) return;
  const x1 = panelRect.x + panelRect.w - 14;
  const x0 = x1 - barPx;
  const y = panelRect.y + panelRect.h - 14;
  ctx.save();
  ctx.strokeStyle = palette.fg;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x0, y);
  ctx.lineTo(x1, y);
  ctx.moveTo(x0, y - 4);
  ctx.lineTo(x0, y + 4);
  ctx.moveTo(x1, y - 4);
  ctx.lineTo(x1, y + 4);
  ctx.stroke();
  ctx.fillStyle = palette.fg;
  ctx.font = "600 10px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(`${barMm} mm`, (x0 + x1) * 0.5, y - 6);
  ctx.restore();
}

function drawAxialOverlays(ctx, panelRect, transform, state, palette) {
  const { volumeMeta, axialSlice, crestMm, hazardMm, frame, pose, clearance } = state;
  ctx.save();
  ctx.beginPath();
  ctx.rect(panelRect.x + 1, panelRect.y + 1, panelRect.w - 2, panelRect.h - 2);
  ctx.clip();

  // Orientation letters derived from the RAS+ affine
  const orient = deriveOrthoOrientationLabels(volumeMeta.affine, "axial");
  ctx.fillStyle = palette.muted;
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(orient.top, panelRect.x + panelRect.w * 0.5, panelRect.y + 34);
  ctx.fillText(orient.bottom, panelRect.x + panelRect.w * 0.5, panelRect.y + panelRect.h - 8);
  ctx.textAlign = "left";
  ctx.fillText(orient.left, panelRect.x + 10, panelRect.y + panelRect.h * 0.5);
  ctx.textAlign = "right";
  ctx.fillText(orient.right, panelRect.x + panelRect.w - 10, panelRect.y + panelRect.h * 0.5);

  // Buccal-lingual cross-section cut plane line
  if (crestMm && frame) {
    const pLing = add3(crestMm, scale3(frame.buccalDir, -16));
    const pBucc = add3(crestMm, scale3(frame.buccalDir, 16));
    const sLing = projectWorldToAxial(volumeMeta, pLing);
    const sBucc = projectWorldToAxial(volumeMeta, pBucc);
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
    const cProj = projectWorldToAxial(volumeMeta, pose.platformMm);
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
    const p = projectWorldToAxial(volumeMeta, crestMm);
    const [x, y] = transform.toCanvas(p.col, p.row);
    const dzSlices = Math.abs(p.sliceIndex - axialSlice.index);
    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.moveTo(x - 8, y);
    ctx.lineTo(x + 8, y);
    ctx.moveTo(x, y - 8);
    ctx.lineTo(x, y + 8);
    ctx.stroke();
    const label = dzSlices > 1.5 ? `Crest (Δz ${(dzSlices * volumeMeta.spacing[2]).toFixed(1)}mm)` : "Crest";
    drawBadge(ctx, x + 9, y - 4, label, palette.bg, palette.accent);
  }

  // Hazard landmark marker
  if (hazardMm) {
    const p = projectWorldToAxial(volumeMeta, hazardMm);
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
    drawBadge(ctx, x + 9, y + 14, "Canal Wall / Sinus", palette.bg, col);
  }

  drawScaleBar(ctx, panelRect, transform.scaleX / volumeMeta.spacing[0], palette);
  ctx.restore();
}

function drawCrossSectionOverlays(ctx, panelRect, transform, state, palette) {
  const { crossSection, crestMm, hazardMm, pose, ridge, clearance } = state;
  ctx.save();
  ctx.beginPath();
  ctx.rect(panelRect.x + 1, panelRect.y + 1, panelRect.w - 2, panelRect.h - 2);
  ctx.clip();

  // Orientation letters: Left = Lingual/Palatal, Right = Buccal, Top = Superior, Bottom = Inferior
  ctx.fillStyle = palette.muted;
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText("Lingual", panelRect.x + 10, panelRect.y + panelRect.h * 0.5);
  ctx.textAlign = "right";
  ctx.fillText("Buccal", panelRect.x + panelRect.w - 10, panelRect.y + panelRect.h * 0.5);
  ctx.textAlign = "center";
  ctx.fillText("Sup", panelRect.x + panelRect.w * 0.5, panelRect.y + 34);
  ctx.fillText("Inf", panelRect.x + panelRect.w * 0.5, panelRect.y + panelRect.h - 8);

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
    drawBadge(ctx, cx + 8, cy - 6, "Crest", palette.bg, palette.accent);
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
    drawBadge(ctx, hx + 9, hy + 14, clearanceLabel, palette.bg, col);
  }

  drawScaleBar(ctx, panelRect, transform.scaleX / crossSection.stepMm, palette);
  ctx.restore();
}

/**
 * Render the interactive workspace canvas in 'plan' (dual), 'cross-section', or 'axial' mode.
 * Returns panel geometry + transforms for accurate pointer hit-testing.
 */
export function renderWorkspaceCanvas(canvas, state) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return { panels: [] };
  const palette = resolveThemeCanvasColors(canvas);
  const w = canvas.width;
  const h = canvas.height;

  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  if (!state.axialSlice || !state.volumeMeta) {
    return { panels: [] };
  }

  const gap = 8;
  const viewMode = state.viewMode || "plan";
  const panels = [];

  const axialWorldZ = voxelToWorld(state.volumeMeta.affine, 0, 0, state.axialSlice.index)[2];
  const axialTitle = `Axial · Z = ${axialWorldZ.toFixed(1)} mm (slice ${state.axialSlice.index + 1}/${state.volumeMeta.dims[2]})`;
  const xsTitle = state.crestMm
    ? `Buccal–Lingual Cross-Section · FDI #${state.toothFdi}`
    : "Buccal–Lingual Cross-Section (place crest on Axial)";

  if (viewMode === "axial") {
    const rect = { x: 0, y: 0, w, h };
    const tr = drawSliceInPanel(ctx, state.axialSlice, rect, {
      windowWidth: state.windowWidth,
      windowCenter: state.windowCenter,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
      title: axialTitle,
      colors: palette,
    });
    drawAxialOverlays(ctx, rect, tr, state, palette);
    panels.push({ id: "axial", rect, transform: tr });
  } else if (viewMode === "cross-section" && state.crossSection) {
    const rect = { x: 0, y: 0, w, h };
    const tr = drawSliceInPanel(ctx, state.crossSection, rect, {
      windowWidth: state.windowWidth,
      windowCenter: state.windowCenter,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
      title: xsTitle,
      colors: palette,
    });
    drawCrossSectionOverlays(ctx, rect, tr, state, palette);
    panels.push({ id: "cross-section", rect, transform: tr });
  } else {
    const stacked = w < 540;
    const leftRect = stacked
      ? { x: 0, y: 0, w, h: Math.floor((h - gap) * 0.5) }
      : { x: 0, y: 0, w: Math.floor((w - gap) * 0.5), h };
    const rightRect = stacked
      ? { x: 0, y: leftRect.h + gap, w, h: h - leftRect.h - gap }
      : { x: leftRect.w + gap, y: 0, w: w - leftRect.w - gap, h };

    const trAxial = drawSliceInPanel(ctx, state.axialSlice, leftRect, {
      windowWidth: state.windowWidth,
      windowCenter: state.windowCenter,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
      title: axialTitle,
      colors: palette,
    });
    drawAxialOverlays(ctx, leftRect, trAxial, state, palette);
    panels.push({ id: "axial", rect: leftRect, transform: trAxial });

    if (state.crossSection) {
      const trXs = drawSliceInPanel(ctx, state.crossSection, rightRect, {
        windowWidth: state.windowWidth,
        windowCenter: state.windowCenter,
        zoom: state.zoom,
        panX: state.panX,
        panY: state.panY,
        title: xsTitle,
        colors: palette,
      });
      drawCrossSectionOverlays(ctx, rightRect, trXs, state, palette);
      panels.push({ id: "cross-section", rect: rightRect, transform: trXs });
    } else {
      ctx.save();
      ctx.fillStyle = palette.bg;
      ctx.fillRect(rightRect.x, rightRect.y, rightRect.w, rightRect.h);
      ctx.strokeStyle = palette.border;
      ctx.strokeRect(rightRect.x + 0.5, rightRect.y + 0.5, rightRect.w - 1, rightRect.h - 1);
      ctx.fillStyle = palette.muted;
      ctx.font = "500 13px Inter, system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(
        "Click Axial slice to place Crest Entry point",
        rightRect.x + rightRect.w * 0.5,
        rightRect.y + rightRect.h * 0.5,
      );
      ctx.restore();
    }
  }

  return { panels };
}

/**
 * Render a frozen implant plan snapshot onto a dedicated offscreen canvas and encode as PNG bytes.
 * Never reads live mutable application state.
 */
export function renderSnapshotPngBytes(planSnapshot, {
  windowWidth = 2200,
  windowCenter = 400,
  colors = null,
} = {}) {
  const width = 1024;
  const height = 560;
  const headerH = 44;
  const gap = 8;

  const canvas =
    typeof document !== "undefined"
      ? Object.assign(document.createElement("canvas"), { width, height })
      : new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  const palette = colors || resolveThemeCanvasColors(typeof document !== "undefined" ? document.documentElement : null);

  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);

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

  const panelW = Math.floor((width - gap) * 0.5);
  const panelH = height - headerH;
  const leftRect = { x: 0, y: headerH, w: panelW, h: panelH };
  const rightRect = { x: panelW + gap, y: headerH, w: width - panelW - gap, h: panelH };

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

  const img = ctx.getImageData(0, 0, width, height);
  return encodeRgbaToPng(img.data, width, height);
}
