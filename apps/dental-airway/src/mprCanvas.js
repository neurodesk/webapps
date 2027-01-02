// Interactive 2x2 Canvas 2D MPR viewer (Axial, Sagittal, Coronal + Axial Area-Profile sparkline)
// and deterministic frozen-snapshot PNG renderer for Airway & Sinus Volumetry,
// powered by `@neurodesk/dental-core/mprViewer`.
import {
  extractOrthoSlice,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import {
  createMprCanvasViewer,
  drawMprCrosshair,
  drawMprPlaceholderPanel,
  drawMprPolyline,
  drawSliceInPanel,
  extractMaskOrthoSlice,
  layoutMprPanels,
  projectVoxelToOrthoPanel,
  renderMprSnapshotPng,
} from "@neurodesk/dental-core/mprViewer";

const MASK_COLOR_AIRWAY = [45, 212, 191, 120];
const MASK_COLOR_SINUS = [56, 189, 248, 115];
const GRAFT_COLOR = [245, 158, 11, 175];

function orthoPanelTitle(vol, plane, sliceIndex, slices) {
  const [nx, ny, nz] = vol.dims;
  const worldPt = voxelToWorld(
    vol.affine,
    plane === "sagittal" ? sliceIndex : slices.sagittal,
    plane === "coronal" ? sliceIndex : slices.coronal,
    plane === "axial" ? sliceIndex : slices.axial,
  );
  if (plane === "axial") return `Axial · Z = ${worldPt[2].toFixed(1)} mm (${sliceIndex + 1}/${nz})`;
  if (plane === "sagittal") return `Sagittal · X = ${worldPt[0].toFixed(1)} mm (${sliceIndex + 1}/${nx})`;
  return `Coronal · Y = ${worldPt[1].toFixed(1)} mm (${sliceIndex + 1}/${ny})`;
}

function drawOrthoOverlay(
  ctx,
  { plane, rect, transform, volume: vol, slices, palette },
  { mode, seedVox, analysis, zMinMm, zMaxMm },
) {
  const { x, y, w, h } = rect;
  const [nx, ny, nz] = vol.dims;

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  // Orthogonal slice crosshairs clipped to the slice image bounds
  const ch = projectVoxelToOrthoPanel(plane, slices.sagittal, slices.coronal, slices.axial, vol.dims, vol.spacing, slices);
  const [chX, chY] = transform.toCanvas(ch.col, ch.row);
  drawMprCrosshair(ctx, rect, chX, chY, palette.muted, {
    alpha: 0.45,
    boundsRect: { x: x + transform.ox, y: y + transform.oy, w: transform.drawW, h: transform.drawH },
  });

  // Z-level guides on sagittal & coronal panels (Z bounds, MCA Z, or sinus floor + graft top)
  if (plane === "sagittal" || plane === "coronal") {
    const midWorld = voxelToWorld(vol.affine, (nx - 1) * 0.5, (ny - 1) * 0.5, 0);
    const drawZGuide = (zWorld, color, label, dashed = true) => {
      if (!Number.isFinite(zWorld)) return;
      const [, , fk] = worldToVoxel(vol.invAffine, midWorld[0], midWorld[1], zWorld);
      if (fk < -0.5 || fk > nz - 0.5) return;
      const [, ly] = transform.toCanvas(0, nz - 1 - fk);
      if (ly < y + 18 || ly > y + h - 6) return;
      drawMprPolyline(
        ctx,
        [[x + transform.ox, ly], [x + transform.ox + transform.drawW, ly]],
        color,
        { lineWidth: dashed ? 1.25 : 1.75, dash: dashed ? [5, 3] : null },
      );
      if (label) {
        ctx.fillStyle = color;
        ctx.font = "600 10px Inter, system-ui, sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(label, x + transform.ox + 4, Math.max(y + 30, ly - 3));
      }
    };

    if (mode === "airway") {
      if (Number.isFinite(zMinMm)) drawZGuide(zMinMm, palette.info, `Zmin ${zMinMm.toFixed(0)}`, true);
      if (Number.isFinite(zMaxMm)) drawZGuide(zMaxMm, palette.info, `Zmax ${zMaxMm.toFixed(0)}`, true);
      if (analysis?.mode === "airway" && analysis.metrics?.mca) {
        drawZGuide(
          analysis.metrics.mca.zMm,
          palette.danger,
          `Axial MCA ${analysis.metrics.mca.areaMm2.toFixed(0)} mm²`,
          false,
        );
      }
    } else if (analysis?.mode === "sinus" && analysis.metrics?.sinus) {
      const s = analysis.metrics.sinus;
      drawZGuide(s.floorZMm, palette.warn, `Floor ${s.floorZMm.toFixed(0)}`, true);
      if (s.graftLiftMm > 0) {
        drawZGuide(s.graftTopZMm, palette.warn, `+${s.graftLiftMm.toFixed(0)} mm`, false);
      }
    }
  }

  // Seed crosshair + circle marker
  if (seedVox) {
    const p = projectVoxelToOrthoPanel(plane, seedVox[0], seedVox[1], seedVox[2], vol.dims, vol.spacing, slices);
    const onSlice = p.deltaVox <= 1;
    const [sx, sy] = transform.toCanvas(p.col, p.row);
    ctx.save();
    ctx.strokeStyle = palette.accent;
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

  ctx.restore();
}

function drawAreaProfilePanel(ctx, { rect, vol, analysis, currentAxialIndex, colors }) {
  const { x, y, w, h } = rect;
  const isSinus = analysis?.mode === "sinus";
  const title = analysis
    ? isSinus
      ? "Sinus Axial Area Profile & Virtual Graft"
      : "Airway Axial Cross-Sectional Area Profile"
    : "Axial Cross-Sectional Area Profile";

  const profile = analysis?.profile ?? [];
  if (!analysis || profile.length === 0) {
    drawMprPlaceholderPanel(
      ctx,
      rect,
      title,
      "Place a seed inside the cavity, then run Segment & Measure.",
      colors,
    );
    return null;
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  ctx.fillStyle = colors.bg;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

  ctx.fillStyle = colors.fg;
  ctx.font = "600 12px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(title, x + 10, y + 17);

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
    const areaVal = maxArea * (i / 4);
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

  // Area curve fill & stroke
  const curveColor = isSinus ? colors.info : colors.accent;
  const curvePts = profile.map((pt) => [xOfZ(pt.zMm), yOfA(pt.areaMm2)]);
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(curvePts[0][0], plotY + plotH);
  for (const [px, py] of curvePts) ctx.lineTo(px, py);
  ctx.lineTo(curvePts[curvePts.length - 1][0], plotY + plotH);
  ctx.closePath();
  ctx.fillStyle = curveColor;
  ctx.globalAlpha = 0.2;
  ctx.fill();
  ctx.restore();

  drawMprPolyline(ctx, curvePts, curveColor, { lineWidth: 2 });

  // Current axial slice vertical indicator
  if (vol && Number.isFinite(currentAxialIndex)) {
    const [nx, ny] = vol.dims;
    const curZ = voxelToWorld(vol.affine, (nx - 1) * 0.5, (ny - 1) * 0.5, currentAxialIndex)[2];
    if (curZ >= zMin - 1e-3 && curZ <= zMax + 1e-3) {
      const cx = xOfZ(curZ);
      drawMprPolyline(ctx, [[cx, plotY], [cx, plotY + plotH]], colors.fg, {
        lineWidth: 1,
        alpha: 0.6,
        dash: [3, 3],
      });
    }
  }

  // Highlight MCA point in airway mode
  if (!isSinus && analysis.metrics.mca) {
    const mca = analysis.metrics.mca;
    const mx = xOfZ(mca.zMm);
    const my = yOfA(mca.areaMm2);
    drawMprPolyline(ctx, [[mx, plotY], [mx, plotY + plotH]], colors.danger, {
      lineWidth: 1.25,
      dash: [3, 3],
    });
    ctx.fillStyle = colors.danger;
    ctx.beginPath();
    ctx.arc(mx, my, 4.5, 0, Math.PI * 2);
    ctx.fill();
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
  return renderMprSnapshotPng(
    1024,
    768,
    (ctx, { width, height, palette }) => {
      const rects = layoutMprPanels(width, height, "quad");
      const baseMaskColor = snapshot.analysis.mode === "sinus" ? MASK_COLOR_SINUS : MASK_COLOR_AIRWAY;
      const panels = [
        { plane: "axial", rect: rects.topLeft },
        { plane: "sagittal", rect: rects.topRight },
        { plane: "coronal", rect: rects.bottomLeft },
      ];

      for (const { plane, rect } of panels) {
        const idx = snapshot.slices[plane];
        const slice = extractOrthoSlice(snapshot.vol, plane, idx);
        const maskData = snapshot.mask?.length
          ? extractMaskOrthoSlice(snapshot.mask, snapshot.vol.dims, plane, slice.index)
          : null;
        const secondaryMaskData = snapshot.graftMask?.length
          ? extractMaskOrthoSlice(snapshot.graftMask, snapshot.vol.dims, plane, slice.index)
          : null;
        const transform = drawSliceInPanel(ctx, slice, rect, {
          windowWidth: snapshot.windowWidth,
          windowCenter: snapshot.windowCenter,
          maskData,
          maskColor: baseMaskColor,
          secondaryMaskData,
          secondaryMaskColor: GRAFT_COLOR,
          pad: 26,
          title: orthoPanelTitle(snapshot.vol, plane, slice.index, snapshot.slices),
          colors: palette,
        });
        drawOrthoOverlay(
          ctx,
          { plane, rect, transform, volume: snapshot.vol, slices: snapshot.slices, palette },
          {
            mode: snapshot.analysis.mode,
            seedVox: snapshot.seedVox,
            analysis: snapshot.analysis,
            zMinMm: snapshot.zMinMm,
            zMaxMm: snapshot.zMaxMm,
          },
        );
      }

      drawAreaProfilePanel(ctx, {
        rect: rects.bottomRight,
        vol: snapshot.vol,
        analysis: snapshot.analysis,
        currentAxialIndex: snapshot.slices.axial,
        colors: palette,
      });
    },
    { canvasEl: referenceEl },
  );
}

/**
 * Create an interactive multiplanar + area-profile canvas controller.
 */
export function createMprCanvasController(canvas, callbacks = {}) {
  let mask = null;
  let graftMask = null;
  let analysis = null;
  let mode = "airway";
  let viewLayout = "mpr"; // "mpr" | "axial"
  let showMask = true;
  let zMinMm = null;
  let zMaxMm = null;
  let seedMm = null;

  function computeSeedVox(vol) {
    if (!vol || !seedMm) return null;
    const [fi, fj, fk] = worldToVoxel(vol.invAffine, seedMm[0], seedMm[1], seedMm[2]);
    return [Math.round(fi), Math.round(fj), Math.round(fk)];
  }

  function roundedHitVoxel(hit, vol) {
    if (!vol || !hit.plane || !hit.slice || hit.col === null || hit.row === null) return null;
    const [nx, ny, nz] = vol.dims;
    let i = 0;
    let j = 0;
    let k = 0;
    if (hit.plane === "axial") {
      i = Math.round(hit.col);
      j = Math.round(ny - 1 - hit.row);
      k = hit.slice.index;
    } else if (hit.plane === "coronal") {
      i = Math.round(hit.col);
      j = hit.slice.index;
      k = Math.round(nz - 1 - hit.row);
    } else {
      i = hit.slice.index;
      j = Math.round(hit.col);
      k = Math.round(nz - 1 - hit.row);
    }
    if (i < 0 || i >= nx || j < 0 || j >= ny || k < 0 || k >= nz) return null;
    return [i, j, k];
  }

  function buildOrthoPanelSpec(plane, rect, vol, slices, seedVox) {
    const idx = slices[plane];
    const baseMaskColor = mode === "sinus" ? MASK_COLOR_SINUS : MASK_COLOR_AIRWAY;
    return {
      id: plane,
      plane,
      rect,
      sliceIndex: idx,
      maskSlice: showMask && mask?.length ? extractMaskOrthoSlice(mask, vol.dims, plane, idx) : null,
      maskColor: baseMaskColor,
      secondaryMaskSlice:
        showMask && graftMask?.length ? extractMaskOrthoSlice(graftMask, vol.dims, plane, idx) : null,
      secondaryMaskColor: GRAFT_COLOR,
      pad: 26,
      showCrosshair: false,
      title: orthoPanelTitle(vol, plane, idx, slices),
      drawOverlay: (ctx, panel) =>
        drawOrthoOverlay(ctx, panel, { mode, seedVox, analysis, zMinMm, zMaxMm }),
    };
  }

  const viewer = createMprCanvasViewer(canvas, {
    windowWidth: 2200,
    windowCenter: 200,
    zoomRange: [0.5, 4],
    wheelMode: "slice",
    panButtons: "primary-drag",
    tapThresholdPx: 5,
    showCrosshairs: false,
    syncSlicesOnPick: false,
    minWidth: 320,
    minHeight: 240,
    getPanels: ({ volume: vol, slices, w, h }) => {
      if (!vol) return [];
      const seedVox = computeSeedVox(vol);
      const specs = [];
      let profileRect;

      if (viewLayout === "axial") {
        const leftW = Math.floor(w * 0.62);
        specs.push(buildOrthoPanelSpec("axial", { x: 0, y: 0, w: leftW, h }, vol, slices, seedVox));
        profileRect = { x: leftW, y: 0, w: w - leftW, h };
      } else {
        const rects = layoutMprPanels(w, h, "quad");
        specs.push(
          buildOrthoPanelSpec("axial", rects.topLeft, vol, slices, seedVox),
          buildOrthoPanelSpec("sagittal", rects.topRight, vol, slices, seedVox),
          buildOrthoPanelSpec("coronal", rects.bottomLeft, vol, slices, seedVox),
        );
        profileRect = rects.bottomRight;
      }

      specs.push({
        id: "profile",
        rect: profileRect,
        drawCustom: (ctx, { rect, palette }) => ({
          profileHit: drawAreaProfilePanel(ctx, {
            rect,
            vol,
            analysis,
            currentAxialIndex: slices.axial,
            colors: palette,
          }),
        }),
      });
      return specs;
    },
    onSliceChange: (nextSlices) => callbacks.onChangeSlices?.(nextSlices),
    onZoomChange: (zoomVal) => callbacks.onZoomChange?.(Math.round(zoomVal * 100) / 100),
    onPick: (hit) => {
      const vol = viewer.getVolume();
      if (!vol) return;
      if (hit.plane) {
        const vox = roundedHitVoxel(hit, vol);
        if (!vox) return;
        const worldMm = voxelToWorld(vol.affine, vox[0], vox[1], vox[2]);
        seedMm = worldMm;
        const nextSlices = { sagittal: vox[0], coronal: vox[1], axial: vox[2] };
        viewer.setSlices(nextSlices);
        callbacks.onPlaceSeed?.(worldMm, vox, nextSlices);
        return;
      }
      const profileHit = hit.customMeta?.profileHit;
      if (hit.id === "profile" && profileHit && analysis?.profile?.length) {
        const { plotX, plotY, plotW, plotH, zMin, zMax } = profileHit;
        if (hit.cx >= plotX && hit.cx <= plotX + plotW && hit.cy >= plotY && hit.cy <= plotY + plotH) {
          const frac = Math.max(0, Math.min(1, (hit.cx - plotX) / Math.max(1, plotW)));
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
          viewer.setSlice("axial", best.sliceIndex, { notify: true });
        }
      }
    },
    onHover: (hit) => {
      const vol = viewer.getVolume();
      if (!vol || !hit.plane) return;
      const vox = roundedHitVoxel(hit, vol);
      if (!vox) return;
      const [i, j, k] = vox;
      const [nx, ny] = vol.dims;
      const intensity = vol.data[i + j * nx + k * nx * ny];
      const worldMm = voxelToWorld(vol.affine, i, j, k);
      callbacks.onHover?.({ plane: hit.plane, voxel: vox, worldMm, intensity });
    },
  });

  return {
    setVolume(newVol) {
      mask = null;
      graftMask = null;
      analysis = null;
      viewer.setVolume(newVol, { notify: false });
    },
    setSegmentation(newMask, newGraftMask, newAnalysis) {
      mask = newMask;
      graftMask = newGraftMask;
      analysis = newAnalysis;
      viewer.render();
    },
    setSeedMm(newSeedMm, centerSlices = false) {
      seedMm = newSeedMm ? [...newSeedMm] : null;
      if (centerSlices && viewer.getVolume() && seedMm) {
        viewer.focusWorldMm(seedMm, { notify: false });
      } else {
        viewer.render();
      }
    },
    setSlices(nextSlices) {
      viewer.setSlices(nextSlices);
    },
    getSlices: viewer.getSlices,
    setDisplayOptions(opts = {}) {
      if (opts.mode !== undefined) mode = opts.mode;
      if (opts.viewLayout !== undefined) viewLayout = opts.viewLayout;
      if (opts.showMask !== undefined) showMask = Boolean(opts.showMask);
      if (opts.zMinMm !== undefined) zMinMm = opts.zMinMm;
      if (opts.zMaxMm !== undefined) zMaxMm = opts.zMaxMm;
      if (Number.isFinite(opts.windowWidth) || Number.isFinite(opts.windowCenter)) {
        viewer.setWindowLevel({
          width: Number.isFinite(opts.windowWidth) ? opts.windowWidth : undefined,
          center: Number.isFinite(opts.windowCenter) ? opts.windowCenter : undefined,
        });
      }
      if (Number.isFinite(opts.zoom)) {
        viewer.setZoom(opts.zoom);
      } else {
        viewer.render();
      }
    },
    resetView: viewer.resetView,
    render: viewer.render,
    destroy: viewer.destroy,
  };
}
