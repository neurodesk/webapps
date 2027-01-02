// Theme-aware interactive 3-panel CBCT MPR & oblique M3/IAN viewer,
// plus frozen-snapshot multi-panel PNG exporter, built on `@neurodesk/dental-core/mprViewer`.
import {
  createMprCanvasViewer,
  drawMprMarker,
  drawMprPolyline,
  drawSliceInPanel,
  layoutMprPanels,
  renderMprSnapshotPng,
  worldToOrthoPanel,
} from "@neurodesk/dental-core/mprViewer";
import { POINT_LANDMARK_DEFS } from "./config.js";

function drawSagittalObliqueAnnotations(ctx, rect, transform, slice, analysis, palette) {
  const proj = slice.projections;
  const toPt = (p) => transform.toCanvas(p.col, p.row);

  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();

  const m2Occ = toPt(proj.points.m2OcclusalMm);
  const m2Cej = toPt(proj.points.m2CejMm);
  const m2Apex = toPt(proj.points.m2ApexMm);
  const m2Dist = toPt(proj.points.m2DistalMm);
  const ramus = toPt(proj.points.ramusAnteriorMm);
  const m3Ctr = toPt(proj.points.m3CrownCenterMm);
  const m3Mes = toPt(proj.points.m3CrownMesialMm);
  const m3Dist = toPt(proj.points.m3CrownDistalMm);
  const m3Apex = toPt(proj.points.m3ApexMm);

  // Occlusal and CEJ horizontal reference planes
  ctx.strokeStyle = palette.muted;
  ctx.lineWidth = 1;
  ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(rect.x + 12, m2Occ[1]);
  ctx.lineTo(rect.x + rect.w - 12, m2Occ[1]);
  ctx.moveTo(rect.x + 12, m2Cej[1]);
  ctx.lineTo(rect.x + rect.w - 12, m2Cej[1]);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = palette.muted;
  ctx.font = "500 10px Inter, system-ui, sans-serif";
  ctx.fillText("Occlusal (A)", rect.x + 14, m2Occ[1] - 4);
  ctx.fillText("CEJ (B/C)", rect.x + 14, m2Cej[1] - 4);

  // Projected retromolar space segment along mesial-distal occlusal axis (M2 distal -> ramus X)
  drawMprPolyline(ctx, [m2Dist, [ramus[0], m2Dist[1]]], palette.info, { lineWidth: 2 });
  if (Math.abs(ramus[1] - m2Dist[1]) > 1.5) {
    drawMprPolyline(ctx, [[ramus[0], m2Dist[1]], ramus], palette.info, { lineWidth: 1, dash: [3, 3] });
  }

  // M2 long axis, M3 long axis, M3 crown width segment, and mandibular canal centerline
  drawMprPolyline(ctx, [m2Apex, m2Occ], palette.accent, { lineWidth: 2 });
  drawMprPolyline(ctx, [m3Apex, m3Ctr], palette.warn, { lineWidth: 2.2 });
  drawMprPolyline(ctx, [m3Mes, m3Dist], palette.warn, { lineWidth: 1.4, dash: [3, 3] });
  drawMprPolyline(ctx, proj.canal.map(toPt), palette.danger, { lineWidth: 2 });

  // Landmark dots
  drawMprMarker(ctx, m2Occ[0], m2Occ[1], "M2-Occ", palette.accent, palette);
  drawMprMarker(ctx, m2Apex[0], m2Apex[1], "M2-Apex", palette.accent, palette);
  drawMprMarker(ctx, ramus[0], ramus[1], "Ramus", palette.info, palette);
  drawMprMarker(ctx, m3Ctr[0], m3Ctr[1], "M3-Ctr", palette.warn, palette);
  drawMprMarker(ctx, m3Apex[0], m3Apex[1], "M3-Apex", palette.warn, palette);

  // Compact Winter + Pell & Gregory callout badge
  const badge =
    `Winter ${analysis.winter.angleDeg >= 0 ? "+" : ""}${analysis.winter.angleDeg.toFixed(1)}° (${analysis.winter.classification})` +
    ` · P&G ${analysis.pellGregory.code} · Ganss ${analysis.pellGregory.ganssRatio.toFixed(2)}`;
  ctx.fillStyle = palette.fg;
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  ctx.fillText(badge, rect.x + 10, rect.y + rect.h - 10);

  ctx.restore();
}

function drawCrossSectionAnnotations(ctx, rect, transform, slice, analysis, palette) {
  const proj = slice.projections;
  const toPt = (p) => transform.toCanvas(p.col, p.row);

  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();

  const apex = toPt(proj.points.m3ApexMm);
  const canalCenter = toPt(proj.closestCanal);
  const radiusCanvas = (slice.canalRadiusPx || 7.5) * transform.scaleX;

  // Mandibular canal lumen circle
  ctx.strokeStyle = palette.danger;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(canalCenter[0], canalCenter[1], Math.max(3, radiusCanvas), 0, Math.PI * 2);
  ctx.stroke();

  // Clearance caliper from M3 apex to closest canal centerline
  drawMprPolyline(
    ctx,
    [apex, canalCenter],
    analysis.canal.wallClearanceMm <= 0.2 ? palette.danger : palette.accent,
    { lineWidth: 2, dash: [4, 3] },
  );

  drawMprMarker(ctx, apex[0], apex[1], "M3-Apex", palette.warn, palette);
  drawMprMarker(ctx, canalCenter[0], canalCenter[1], "IAN", palette.danger, palette);

  // Orientation labels (Lingual left, Buccal right)
  ctx.fillStyle = palette.muted;
  ctx.font = "500 10px Inter, system-ui, sans-serif";
  ctx.fillText("Lingual", rect.x + 10, rect.y + 34);
  ctx.fillText("Buccal", rect.x + rect.w - 46, rect.y + 34);

  const badge =
    `Wall ${analysis.canal.wallClearanceMm.toFixed(2)} mm · Center ${analysis.canal.centerlineDistanceMm.toFixed(2)} mm (${analysis.canal.canalPosition})`;
  ctx.fillStyle = palette.fg;
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  ctx.fillText(badge, rect.x + 10, rect.y + rect.h - 10);

  ctx.restore();
}

function drawAxialObliqueAnnotations(ctx, rect, transform, slice, _analysis, palette) {
  const proj = slice.projections;
  const toPt = (p) => transform.toCanvas(p.col, p.row);

  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();

  drawMprPolyline(ctx, proj.canal.map(toPt), palette.danger, { lineWidth: 2 });

  const apex = toPt(proj.points.m3ApexMm);
  const closest = toPt(proj.closestCanal);
  const m2Cej = toPt(proj.points.m2CejMm);
  const m3Ctr = toPt(proj.points.m3CrownCenterMm);

  drawMprMarker(ctx, m2Cej[0], m2Cej[1], "M2", palette.accent, palette);
  drawMprMarker(ctx, m3Ctr[0], m3Ctr[1], "M3-Ctr", palette.warn, palette);
  drawMprMarker(ctx, apex[0], apex[1], "M3-Apex", palette.warn, palette);
  drawMprMarker(ctx, closest[0], closest[1], "IAN", palette.danger, palette);

  ctx.fillStyle = palette.muted;
  ctx.font = "500 10px Inter, system-ui, sans-serif";
  ctx.fillText("Lingual", rect.x + 10, rect.y + 34);
  ctx.fillText("Buccal", rect.x + rect.w - 46, rect.y + 34);

  ctx.restore();
}

function drawOrthoLandmarks(ctx, { plane, rect, transform, volume, slices, palette }, lm, activeId) {
  if (!lm) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();

  const projectWorld = (ptMm) => {
    const p = worldToOrthoPanel(volume, plane, ptMm, slices);
    const [cx, cy] = transform.toCanvas(p.col, p.row);
    return { cx, cy, deltaVox: p.deltaVox };
  };

  if (Array.isArray(lm.canalPointsMm) && lm.canalPointsMm.length > 0) {
    const projected = lm.canalPointsMm.map(projectWorld);
    drawMprPolyline(ctx, projected.map((p) => [p.cx, p.cy]), palette.danger, { lineWidth: 2 });
    projected.forEach((p, idx) => {
      drawMprMarker(ctx, p.cx, p.cy, `C${idx + 1}`, palette.danger, palette, {
        faded: p.deltaVox > 6,
      });
    });
  }

  for (const def of POINT_LANDMARK_DEFS) {
    const pt = lm[def.id];
    if (!pt) continue;
    const p = projectWorld(pt);
    const color = def.id.startsWith("m3")
      ? palette.warn
      : def.id === "ramusAnteriorMm"
        ? palette.info
        : palette.accent;
    drawMprMarker(ctx, p.cx, p.cy, def.short, color, palette, {
      active: activeId === def.id,
      faded: p.deltaVox > 6,
    });
  }

  ctx.restore();
}

/**
 * Render the frozen 3-panel annotated analysis snapshot to an offscreen canvas and return PNG bytes.
 */
export function renderAnnotatedSnapshotPng({
  analysis,
  obliqueSlices,
  windowWidth,
  windowCenter,
  inputName,
  canvasEl = null,
}) {
  return renderMprSnapshotPng(
    960,
    640,
    (ctx, { palette }) => {
      const sagRect = { x: 0, y: 0, w: 480, h: 360 };
      const crossRect = { x: 480, y: 0, w: 480, h: 360 };
      const axialRect = { x: 0, y: 360, w: 480, h: 280 };
      const summaryRect = { x: 480, y: 360, w: 480, h: 280 };

      const sagTx = drawSliceInPanel(ctx, obliqueSlices.sagittal, sagRect, {
        windowWidth,
        windowCenter,
        title: `Sagittal M2/M3 Oblique · FDI #${analysis.toothFdi}`,
        colors: palette,
      });
      drawSagittalObliqueAnnotations(ctx, sagRect, sagTx, obliqueSlices.sagittal, analysis, palette);

      const crossTx = drawSliceInPanel(ctx, obliqueSlices.crossSection, crossRect, {
        windowWidth,
        windowCenter,
        title: "Cross-Sectional M3 / Mandibular Canal",
        colors: palette,
      });
      drawCrossSectionAnnotations(ctx, crossRect, crossTx, obliqueSlices.crossSection, analysis, palette);

      const axialTx = drawSliceInPanel(ctx, obliqueSlices.axial, axialRect, {
        windowWidth,
        windowCenter,
        title: "Axial M3 Apex & Canal",
        colors: palette,
      });
      drawAxialObliqueAnnotations(ctx, axialRect, axialTx, obliqueSlices.axial, analysis, palette);

      // Summary card panel (bottom-right)
      ctx.save();
      ctx.fillStyle = palette.surface;
      ctx.fillRect(summaryRect.x, summaryRect.y, summaryRect.w, summaryRect.h);
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1;
      ctx.strokeRect(summaryRect.x + 0.5, summaryRect.y + 0.5, summaryRect.w - 1, summaryRect.h - 1);

      const lines = [
        `Third Molar Assessment Summary · FDI #${analysis.toothFdi}`,
        `Volume: ${inputName}`,
        `Winter Angulation: ${analysis.winter.angleDeg >= 0 ? "+" : ""}${analysis.winter.angleDeg.toFixed(1)}° (${analysis.winter.classification})`,
        `Pell & Gregory: Class ${analysis.pellGregory.ramusClass}, Level ${analysis.pellGregory.level} (${analysis.pellGregory.code})`,
        `Ganss Ratio: ${analysis.pellGregory.ganssRatio.toFixed(2)} — ${analysis.pellGregory.ganssPrognosis}`,
        `Retromolar Space: ${analysis.pellGregory.retromolarSpaceMm.toFixed(2)} mm · M3 Width: ${analysis.pellGregory.m3CrownWidthMm.toFixed(2)} mm`,
        `3D Canal Centerline: ${analysis.canal.centerlineDistanceMm.toFixed(2)} mm (r = ${analysis.canal.canalRadiusMm.toFixed(1)} mm)`,
        `3D Canal Wall Clearance: ${analysis.canal.wallClearanceMm.toFixed(2)} mm (${analysis.canal.canalPosition})`,
        `Proximity: ${analysis.canal.proximityTier}`,
        `Rood & Shehab Signs: ${analysis.roodShehab.positiveCount} / ${analysis.roodShehab.totalCount} present`,
      ];

      let y = summaryRect.y + 26;
      lines.forEach((line, idx) => {
        ctx.fillStyle = idx === 0 ? palette.accent : palette.fg;
        ctx.font =
          idx === 0
            ? "700 13px Inter, system-ui, sans-serif"
            : "500 12px Inter, system-ui, sans-serif";
        ctx.fillText(line, summaryRect.x + 16, y);
        y += idx === 0 ? 26 : 21;
      });

      ctx.fillStyle = palette.muted;
      ctx.font = "500 10px Inter, system-ui, sans-serif";
      ctx.fillText(
        "Research and educational tool only; not a medical device or clinical diagnosis.",
        summaryRect.x + 16,
        summaryRect.y + summaryRect.h - 14,
      );
      ctx.restore();
    },
    { canvasEl },
  );
}

function normalizeSlicesPatch(patch) {
  if (!patch) return null;
  const out = {};
  if (patch.sagittal !== undefined) out.sagittal = patch.sagittal;
  else if (patch.i !== undefined) out.sagittal = patch.i;
  if (patch.coronal !== undefined) out.coronal = patch.coronal;
  else if (patch.j !== undefined) out.coronal = patch.j;
  if (patch.axial !== undefined) out.axial = patch.axial;
  else if (patch.k !== undefined) out.axial = patch.k;
  return out;
}

/**
 * Interactive 3-panel CBCT MPR & Oblique viewer attached to a single <canvas>.
 */
export function createThirdMolarViewer(canvas, callbacks = {}) {
  let mode = "mpr"; // "mpr" | "oblique"
  let obliqueRun = null;

  const viewer = createMprCanvasViewer(canvas, {
    layout: "two-top-one-bottom",
    wheelMode: "zoom",
    panButtons: "shift-or-aux",
    perPanelPan: false,
    zoomRange: [0.5, 6],
    showCrosshairs: true,
    syncSlicesOnPick: false,
    minWidth: 1,
    minHeight: 1,
    getPanels: ({ volume, slices, w, h }) => {
      if (!volume) return [];
      const rects = layoutMprPanels(w, h, "two-top-one-bottom");
      if (mode === "oblique" && obliqueRun?.obliqueSlices && obliqueRun?.analysis) {
        const { analysis, obliqueSlices } = obliqueRun;
        return [
          {
            id: "oblique-sagittal",
            rect: rects.topLeft,
            slice: obliqueSlices.sagittal,
            title: `Sagittal M2/M3 Oblique · FDI #${analysis.toothFdi}`,
            drawOverlay: (ctx, panel) =>
              drawSagittalObliqueAnnotations(
                ctx,
                panel.rect,
                panel.transform,
                obliqueSlices.sagittal,
                analysis,
                panel.palette,
              ),
          },
          {
            id: "oblique-cross",
            rect: rects.topRight,
            slice: obliqueSlices.crossSection,
            title: "Cross-Sectional M3 / Mandibular Canal",
            drawOverlay: (ctx, panel) =>
              drawCrossSectionAnnotations(
                ctx,
                panel.rect,
                panel.transform,
                obliqueSlices.crossSection,
                analysis,
                panel.palette,
              ),
          },
          {
            id: "oblique-axial",
            rect: rects.bottom,
            slice: obliqueSlices.axial,
            title: "Axial M3 Apex & Canal",
            drawOverlay: (ctx, panel) =>
              drawAxialObliqueAnnotations(
                ctx,
                panel.rect,
                panel.transform,
                obliqueSlices.axial,
                analysis,
                panel.palette,
              ),
          },
        ];
      }
      return [
        {
          id: "sagittal",
          plane: "sagittal",
          rect: rects.topLeft,
          title: `Sagittal (X = ${slices.sagittal}/${volume.dims[0] - 1})`,
        },
        {
          id: "coronal",
          plane: "coronal",
          rect: rects.topRight,
          title: `Cross-Section / Coronal (Y = ${slices.coronal}/${volume.dims[1] - 1})`,
        },
        {
          id: "axial",
          plane: "axial",
          rect: rects.bottom,
          title: `Axial (Z = ${slices.axial}/${volume.dims[2] - 1})`,
        },
      ];
    },
    getPanelOverlay: (ctx, panel) => {
      if (mode !== "mpr") return;
      drawOrthoLandmarks(
        ctx,
        panel,
        callbacks.getLandmarks?.(),
        callbacks.getActiveLandmarkId?.(),
      );
    },
    onSliceChange: (nextSlices) => {
      callbacks.onSliceChange?.(nextSlices);
    },
    onPick: (hit) => {
      if (mode !== "mpr" || !hit.inBounds || !hit.worldMm) return;
      callbacks.onPlacePoint?.({
        plane: hit.plane,
        voxel: hit.voxel,
        worldMm: hit.worldMm,
        hu: hit.intensity,
      });
    },
    onHover: (hit) => {
      if (mode !== "mpr" || !hit.inBounds || !hit.worldMm) return;
      callbacks.onHover?.({
        plane: hit.plane,
        voxel: hit.voxel,
        worldMm: hit.worldMm,
        hu: hit.intensity,
      });
    },
  });

  return {
    ...viewer,
    setVolume(vol, initialSlices = null) {
      viewer.setVolume(vol, {
        slices: normalizeSlicesPatch(initialSlices),
        notify: false,
      });
    },
    setSlices(next) {
      viewer.setSlices(normalizeSlicesPatch(next));
    },
    setMode(nextMode, runSnapshot = null) {
      mode = nextMode;
      obliqueRun = runSnapshot;
      viewer.cancelDrag();
      viewer.setViewMode(nextMode);
    },
  };
}
