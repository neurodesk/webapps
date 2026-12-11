// Theme-aware interactive 3-panel CBCT MPR & oblique M3/IAN viewer,
// plus frozen-snapshot multi-panel PNG exporter.
import {
  extractOrthoSlice,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import {
  drawSliceInPanel,
  encodeRgbaToPng,
  resolveThemeCanvasColors,
} from "@neurodesk/dental-core/mprViewer";
import { POINT_LANDMARK_DEFS } from "./config.js";

function getPalette(el) {
  const base = resolveThemeCanvasColors(el);
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return base;
  }
  const cs = getComputedStyle(document.documentElement);
  const read = (token, fallback) => cs.getPropertyValue(token).trim() || fallback;
  return {
    ...base,
    bg: read("--nd-color-bg", base.bg),
    surface: read("--nd-color-surface", base.bg),
    fg: read("--nd-color-text", base.fg),
    muted: read("--nd-color-text-muted", base.muted),
    border: read("--nd-color-border", base.border),
    accent: read("--nd-color-primary", base.accent),
    warn: read("--nd-color-warning", base.warn),
    danger: read("--nd-color-error", base.danger),
    info: read("--nd-color-accent", base.info),
  };
}

function layoutThreePanels(width, height) {
  if (width >= 520) {
    const halfW = Math.floor(width * 0.5);
    const topH = Math.floor(height * 0.56);
    return {
      sagittal: { x: 0, y: 0, w: halfW, h: topH },
      cross: { x: halfW, y: 0, w: width - halfW, h: topH },
      axial: { x: 0, y: topH, w: width, h: height - topH },
    };
  }
  const rowH = Math.floor(height / 3);
  return {
    sagittal: { x: 0, y: 0, w: width, h: rowH },
    cross: { x: 0, y: rowH, w: width, h: rowH },
    axial: { x: 0, y: rowH * 2, w: width, h: height - rowH * 2 },
  };
}

function drawCrosshair(ctx, rect, cx, cy, color) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();
  ctx.strokeStyle = color;
  ctx.globalAlpha = 0.35;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(rect.x, cy);
  ctx.lineTo(rect.x + rect.w, cy);
  ctx.moveTo(cx, rect.y);
  ctx.lineTo(cx, rect.y + rect.h);
  ctx.stroke();
  ctx.restore();
}

function drawMarker(ctx, x, y, label, color, fg, { active = false, faded = false } = {}) {
  ctx.save();
  ctx.globalAlpha = faded ? 0.45 : 1;
  ctx.fillStyle = color;
  ctx.strokeStyle = fg;
  ctx.lineWidth = active ? 2 : 1.2;
  ctx.beginPath();
  ctx.arc(x, y, active ? 5.5 : 4, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  if (label) {
    ctx.font = active
      ? "600 11px Inter, system-ui, sans-serif"
      : "500 10px Inter, system-ui, sans-serif";
    ctx.fillStyle = fg;
    ctx.fillText(label, x + 7, y - 5);
  }
  ctx.restore();
}

function drawPolyline(ctx, pts, color, lineWidth = 2) {
  if (pts.length < 2) return;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  ctx.stroke();
  ctx.restore();
}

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
  ctx.strokeStyle = palette.info;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(m2Dist[0], m2Dist[1]);
  ctx.lineTo(ramus[0], m2Dist[1]);
  ctx.stroke();
  if (Math.abs(ramus[1] - m2Dist[1]) > 1.5) {
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(ramus[0], m2Dist[1]);
    ctx.lineTo(ramus[0], ramus[1]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // M2 long axis
  ctx.strokeStyle = palette.accent;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(m2Apex[0], m2Apex[1]);
  ctx.lineTo(m2Occ[0], m2Occ[1]);
  ctx.stroke();

  // M3 long axis
  ctx.strokeStyle = palette.warn;
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(m3Apex[0], m3Apex[1]);
  ctx.lineTo(m3Ctr[0], m3Ctr[1]);
  ctx.stroke();

  // M3 crown width segment
  ctx.strokeStyle = palette.warn;
  ctx.lineWidth = 1.4;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(m3Mes[0], m3Mes[1]);
  ctx.lineTo(m3Dist[0], m3Dist[1]);
  ctx.stroke();
  ctx.setLineDash([]);

  // Mandibular canal centerline
  const canalPts = proj.canal.map(toPt);
  drawPolyline(ctx, canalPts, palette.danger, 2);

  // Landmark dots
  drawMarker(ctx, m2Occ[0], m2Occ[1], "M2-Occ", palette.accent, palette.fg);
  drawMarker(ctx, m2Apex[0], m2Apex[1], "M2-Apex", palette.accent, palette.fg);
  drawMarker(ctx, ramus[0], ramus[1], "Ramus", palette.info, palette.fg);
  drawMarker(ctx, m3Ctr[0], m3Ctr[1], "M3-Ctr", palette.warn, palette.fg);
  drawMarker(ctx, m3Apex[0], m3Apex[1], "M3-Apex", palette.warn, palette.fg);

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
  ctx.strokeStyle = analysis.canal.wallClearanceMm <= 0.2 ? palette.danger : palette.accent;
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(apex[0], apex[1]);
  ctx.lineTo(canalCenter[0], canalCenter[1]);
  ctx.stroke();
  ctx.setLineDash([]);

  drawMarker(ctx, apex[0], apex[1], "M3-Apex", palette.warn, palette.fg);
  drawMarker(ctx, canalCenter[0], canalCenter[1], "IAN", palette.danger, palette.fg);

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

function drawAxialObliqueAnnotations(ctx, rect, transform, slice, analysis, palette) {
  const proj = slice.projections;
  const toPt = (p) => transform.toCanvas(p.col, p.row);

  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();

  const canalPts = proj.canal.map(toPt);
  drawPolyline(ctx, canalPts, palette.danger, 2);

  const apex = toPt(proj.points.m3ApexMm);
  const closest = toPt(proj.closestCanal);
  const m2Cej = toPt(proj.points.m2CejMm);
  const m3Ctr = toPt(proj.points.m3CrownCenterMm);

  drawMarker(ctx, m2Cej[0], m2Cej[1], "M2", palette.accent, palette.fg);
  drawMarker(ctx, m3Ctr[0], m3Ctr[1], "M3-Ctr", palette.warn, palette.fg);
  drawMarker(ctx, apex[0], apex[1], "M3-Apex", palette.warn, palette.fg);
  drawMarker(ctx, closest[0], closest[1], "IAN", palette.danger, palette.fg);

  ctx.fillStyle = palette.muted;
  ctx.font = "500 10px Inter, system-ui, sans-serif";
  ctx.fillText("Lingual", rect.x + 10, rect.y + 34);
  ctx.fillText("Buccal", rect.x + rect.w - 46, rect.y + 34);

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
  const width = 960;
  const height = 640;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const palette = getPalette(canvasEl);

  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);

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

  const img = ctx.getImageData(0, 0, width, height);
  return encodeRgbaToPng(img.data, width, height);
}

/**
 * Interactive 3-panel CBCT MPR & Oblique viewer attached to a single <canvas>.
 */
export function createThirdMolarViewer(canvas, callbacks = {}) {
  let volume = null;
  let slices = { i: 0, j: 0, k: 0 };
  let windowWidth = 2200;
  let windowCenter = 400;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let mode = "mpr"; // "mpr" | "oblique"
  let obliqueRun = null;

  let panelTransforms = null;
  let isPanning = false;
  let panStart = null;
  let activePointers = new Map();
  let lastPinchDist = null;
  let pendingTap = null;
  let pinchGestureActive = false;

  function syncCanvasSize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    return { w: Math.max(1, Math.round(rect.width)), h: Math.max(1, Math.round(rect.height)), dpr };
  }

  function renderOrthoPanel(ctx, plane, index, rect, palette) {
    const ortho = extractOrthoSlice(volume, plane, index);
    const titles = {
      sagittal: `Sagittal (X = ${ortho.index}/${volume.dims[0] - 1})`,
      coronal: `Cross-Section / Coronal (Y = ${ortho.index}/${volume.dims[1] - 1})`,
      axial: `Axial (Z = ${ortho.index}/${volume.dims[2] - 1})`,
    };
    const tx = drawSliceInPanel(ctx, ortho, rect, {
      windowWidth,
      windowCenter,
      zoom,
      panX,
      panY,
      title: titles[plane],
      colors: palette,
    });

    const [nx, ny, nz] = volume.dims;
    // Draw live crosshair for current slice position
    let chCol;
    let chRow;
    if (plane === "sagittal") {
      chCol = slices.j;
      chRow = nz - 1 - slices.k;
    } else if (plane === "coronal") {
      chCol = slices.i;
      chRow = nz - 1 - slices.k;
    } else {
      chCol = slices.i;
      chRow = ny - 1 - slices.j;
    }
    const [chX, chY] = tx.toCanvas(chCol, chRow);
    drawCrosshair(ctx, rect, chX, chY, palette.info);

    // Draw placed 3D landmarks & canal points projected onto this orthogonal plane
    const lm = callbacks.getLandmarks?.();
    const activeId = callbacks.getActiveLandmarkId?.();
    if (lm) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(rect.x, rect.y, rect.w, rect.h);
      ctx.clip();

      const projectWorld = (ptMm) => {
        const [fi, fj, fk] = worldToVoxel(volume.invAffine, ptMm[0], ptMm[1], ptMm[2]);
        let col;
        let row;
        let distVox;
        if (plane === "sagittal") {
          col = fj;
          row = nz - 1 - fk;
          distVox = Math.abs(fi - slices.i);
        } else if (plane === "coronal") {
          col = fi;
          row = nz - 1 - fk;
          distVox = Math.abs(fj - slices.j);
        } else {
          col = fi;
          row = ny - 1 - fj;
          distVox = Math.abs(fk - slices.k);
        }
        const [cx, cy] = tx.toCanvas(col, row);
        return { cx, cy, distVox };
      };

      // Canal polyline
      if (Array.isArray(lm.canalPointsMm) && lm.canalPointsMm.length > 0) {
        const projected = lm.canalPointsMm.map(projectWorld);
        drawPolyline(
          ctx,
          projected.map((p) => [p.cx, p.cy]),
          palette.danger,
          2,
        );
        projected.forEach((p, idx) => {
          drawMarker(ctx, p.cx, p.cy, `C${idx + 1}`, palette.danger, palette.fg, {
            faded: p.distVox > 6,
          });
        });
      }

      // Anatomical landmarks
      for (const def of POINT_LANDMARK_DEFS) {
        const pt = lm[def.id];
        if (!pt) continue;
        const p = projectWorld(pt);
        const color = def.id.startsWith("m3")
          ? palette.warn
          : def.id === "ramusAnteriorMm"
            ? palette.info
            : palette.accent;
        drawMarker(ctx, p.cx, p.cy, def.short, color, palette.fg, {
          active: activeId === def.id,
          faded: p.distVox > 6,
        });
      }

      ctx.restore();
    }

    return { plane, rect, tx, ortho };
  }

  function render() {
    const { w, h, dpr } = syncCanvasSize();
    const ctx = canvas.getContext("2d");
    const palette = getPalette(canvas);

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);

    if (!volume) {
      panelTransforms = null;
      ctx.restore();
      return;
    }

    const layout = layoutThreePanels(w, h);

    if (mode === "oblique" && obliqueRun?.obliqueSlices && obliqueRun?.analysis) {
      const { analysis, obliqueSlices } = obliqueRun;
      const sagTx = drawSliceInPanel(ctx, obliqueSlices.sagittal, layout.sagittal, {
        windowWidth,
        windowCenter,
        zoom,
        panX,
        panY,
        title: `Sagittal M2/M3 Oblique · FDI #${analysis.toothFdi}`,
        colors: palette,
      });
      drawSagittalObliqueAnnotations(
        ctx,
        layout.sagittal,
        sagTx,
        obliqueSlices.sagittal,
        analysis,
        palette,
      );

      const crossTx = drawSliceInPanel(ctx, obliqueSlices.crossSection, layout.cross, {
        windowWidth,
        windowCenter,
        zoom,
        panX,
        panY,
        title: "Cross-Sectional M3 / Mandibular Canal",
        colors: palette,
      });
      drawCrossSectionAnnotations(
        ctx,
        layout.cross,
        crossTx,
        obliqueSlices.crossSection,
        analysis,
        palette,
      );

      const axialTx = drawSliceInPanel(ctx, obliqueSlices.axial, layout.axial, {
        windowWidth,
        windowCenter,
        zoom,
        panX,
        panY,
        title: "Axial M3 Apex & Canal",
        colors: palette,
      });
      drawAxialObliqueAnnotations(
        ctx,
        layout.axial,
        axialTx,
        obliqueSlices.axial,
        analysis,
        palette,
      );
      panelTransforms = null;
      ctx.restore();
      return;
    }

    panelTransforms = [
      renderOrthoPanel(ctx, "sagittal", slices.i, layout.sagittal, palette),
      renderOrthoPanel(ctx, "coronal", slices.j, layout.cross, palette),
      renderOrthoPanel(ctx, "axial", slices.k, layout.axial, palette),
    ];
    ctx.restore();
  }

  function hitTestPanel(clientX, clientY) {
    if (!volume || !panelTransforms) return null;
    const rect = canvas.getBoundingClientRect();
    const cx = clientX - rect.left;
    const cy = clientY - rect.top;
    for (const panel of panelTransforms) {
      const r = panel.rect;
      if (cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h) {
        const [col, row] = panel.tx.toSlice(cx, cy);
        if (col < 0 || row < 0 || col > panel.ortho.width - 1 || row > panel.ortho.height - 1) {
          return null;
        }
        const [nx, ny, nz] = volume.dims;
        let fi;
        let fj;
        let fk;
        if (panel.plane === "sagittal") {
          fi = slices.i;
          fj = Math.max(0, Math.min(ny - 1, col));
          fk = Math.max(0, Math.min(nz - 1, nz - 1 - row));
        } else if (panel.plane === "coronal") {
          fi = Math.max(0, Math.min(nx - 1, col));
          fj = slices.j;
          fk = Math.max(0, Math.min(nz - 1, nz - 1 - row));
        } else {
          fi = Math.max(0, Math.min(nx - 1, col));
          fj = Math.max(0, Math.min(ny - 1, ny - 1 - row));
          fk = slices.k;
        }
        const worldMm = voxelToWorld(volume.affine, fi, fj, fk);
        const rawIdx =
          Math.round(fi) + Math.round(fj) * nx + Math.round(fk) * nx * ny;
        const hu = volume.data[rawIdx];
        return { plane: panel.plane, voxel: [fi, fj, fk], worldMm, hu };
      }
    }
    return null;
  }

  function onPointerDown(event) {
    if (!volume) return;
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (activePointers.size >= 2) {
      pendingTap = null;
      pinchGestureActive = true;
      isPanning = false;
      panStart = null;
      if (activePointers.size === 2) {
        const [a, b] = [...activePointers.values()];
        lastPinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      }
      return;
    }
    if (event.button === 1 || event.button === 2 || event.shiftKey) {
      pendingTap = null;
      isPanning = true;
      panStart = { x: event.clientX - panX, y: event.clientY - panY };
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }
    if (event.button === 0 && mode === "mpr" && !pinchGestureActive) {
      const hit = hitTestPanel(event.clientX, event.clientY);
      if (hit) {
        pendingTap = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          hit,
        };
      }
    }
  }

  function onPointerMove(event) {
    if (!volume) return;
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (pendingTap && pendingTap.pointerId === event.pointerId) {
      if (Math.hypot(event.clientX - pendingTap.startX, event.clientY - pendingTap.startY) >= 6) {
        pendingTap = null;
      }
    }
    if (activePointers.size >= 2) {
      pendingTap = null;
      pinchGestureActive = true;
      if (activePointers.size === 2 && lastPinchDist) {
        const [a, b] = [...activePointers.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist > 8) {
          zoom = Math.max(0.5, Math.min(6, zoom * (dist / lastPinchDist)));
          lastPinchDist = dist;
          render();
        }
      }
      return;
    }
    if (isPanning && panStart) {
      panX = event.clientX - panStart.x;
      panY = event.clientY - panStart.y;
      render();
      return;
    }
    if (mode === "mpr") {
      const hit = hitTestPanel(event.clientX, event.clientY);
      if (hit) {
        callbacks.onHover?.(hit);
      }
    }
  }

  function onPointerUp(event) {
    const shouldCommitTap =
      !pinchGestureActive &&
      activePointers.size === 1 &&
      pendingTap &&
      pendingTap.pointerId === event.pointerId &&
      Math.hypot(event.clientX - pendingTap.startX, event.clientY - pendingTap.startY) < 6;
    const tapHit = shouldCommitTap ? pendingTap.hit : null;
    if (pendingTap?.pointerId === event.pointerId) {
      pendingTap = null;
    }
    activePointers.delete(event.pointerId);
    if (activePointers.size < 2) lastPinchDist = null;
    if (activePointers.size === 0) pinchGestureActive = false;
    if (isPanning) {
      isPanning = false;
      panStart = null;
    }
    if (tapHit && mode === "mpr") {
      callbacks.onPlacePoint?.(tapHit);
    }
  }

  function onPointerCancel(event) {
    if (pendingTap?.pointerId === event.pointerId) {
      pendingTap = null;
    }
    activePointers.delete(event.pointerId);
    if (activePointers.size < 2) lastPinchDist = null;
    if (activePointers.size === 0) pinchGestureActive = false;
    if (isPanning) {
      isPanning = false;
      panStart = null;
    }
  }

  function onWheel(event) {
    if (!volume) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoom = Math.max(0.5, Math.min(6, zoom * factor));
    render();
  }

  function onContextMenu(event) {
    if (volume) event.preventDefault();
  }

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerCancel);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", onContextMenu);

  const resizeObserver = new ResizeObserver(() => render());
  resizeObserver.observe(canvas);

  const themeObserver = new MutationObserver(() => render());
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-neurodesk-theme", "data-theme"],
  });

  return {
    setVolume(vol, initialSlices = null) {
      volume = vol;
      pendingTap = null;
      if (vol) {
        slices = initialSlices || {
          i: Math.floor(vol.dims[0] / 2),
          j: Math.floor(vol.dims[1] / 2),
          k: Math.floor(vol.dims[2] / 2),
        };
      }
      zoom = 1;
      panX = 0;
      panY = 0;
      render();
    },
    setSlices(next) {
      slices = { ...slices, ...next };
      render();
    },
    setWindowLevel({ width, center }) {
      if (Number.isFinite(width)) windowWidth = width;
      if (Number.isFinite(center)) windowCenter = center;
      render();
    },
    setMode(nextMode, runSnapshot = null) {
      mode = nextMode;
      obliqueRun = runSnapshot;
      pendingTap = null;
      render();
    },
    zoomBy(factor) {
      zoom = Math.max(0.5, Math.min(6, zoom * factor));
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
      canvas.removeEventListener("pointercancel", onPointerCancel);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("contextmenu", onContextMenu);
      resizeObserver.disconnect();
      themeObserver.disconnect();
    },
  };
}
