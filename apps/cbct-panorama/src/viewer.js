// Interactive theme-aware Canvas 2D multi-panel viewer for CBCT Panorama:
// - Axial slice with editable Catmull-Rom arch spline and active cross-section tick
// - Curved panoramic MPR with click/drag cross-section selection and mm tick scale
// - Active buccal-lingual perpendicular cross-section with orientation & mm ruler
import {
  extractOrthoSlice,
  resampleArchSpline3d,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import {
  drawSliceInPanel,
  resolveThemeCanvasColors,
} from "@neurodesk/dental-core/mprViewer";
import {
  computePanoramaDisplayWindow,
  deriveAxialOrientationLabels,
  derivePanoramaEndLabels,
} from "./core/panorama.js";
import { LIMITS, validateArchControlPoints } from "./config.js";

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function pointInRect(px, py, rect) {
  return rect && px >= rect.x && px <= rect.x + rect.w && py >= rect.y && py <= rect.y + rect.h;
}

export function createCbctPanoramaViewer(canvas, callbacks = {}) {
  const ctx = canvas.getContext("2d");

  let volume = null;
  let axialSliceIndex = 0;
  let axialSliceCache = null;
  let controlPointsMm = [];
  let selectedPointIndex = 0;
  let addPointMode = false;
  let reconstruction = null;
  let activeCrossSectionIndex = 0;
  let viewMode = "all"; // "all" | "axial" | "panorama" | "cross-section"
  let windowWidth = 2500;
  let windowLevel = 500;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let locked = false;

  // Layout rects and slice transforms updated on each render for hit-testing
  let panels = { axial: null, cross: null, pano: null };
  let transforms = { axial: null, cross: null, pano: null };

  // Pointer drag state
  let activePointerId = null;
  let dragKind = null; // "arch-point" | "pano-scrub" | "pan"
  let dragStart = null;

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

  function getAxialSlice() {
    if (!volume) return null;
    if (!axialSliceCache || axialSliceCache.index !== axialSliceIndex) {
      axialSliceCache = extractOrthoSlice(volume, "axial", axialSliceIndex);
    }
    return axialSliceCache;
  }

  function worldToAxialCanvas(worldPt, axialTransform) {
    const [, ny] = volume.dims;
    const [fi, fj] = worldToVoxel(volume.invAffine, worldPt[0], worldPt[1], worldPt[2]);
    return axialTransform.toCanvas(fi, ny - 1 - fj);
  }

  function axialCanvasToWorld(cx, cy, axialTransform) {
    const [nx, ny] = volume.dims;
    const [col, row] = axialTransform.toSlice(cx, cy);
    const fi = clamp(col, 0, nx - 1);
    const fj = clamp(ny - 1 - row, 0, ny - 1);
    const pt = voxelToWorld(volume.affine, fi, fj, axialSliceIndex);
    return pt.map((v) => Number(v.toFixed(2)));
  }

  function computePanelRects(w, h) {
    if (viewMode === "axial") {
      return { axial: { x: 0, y: 0, w, h }, cross: null, pano: null };
    }
    if (viewMode === "panorama") {
      return { axial: null, cross: null, pano: { x: 0, y: 0, w, h } };
    }
    if (viewMode === "cross-section") {
      return { axial: null, cross: { x: 0, y: 0, w, h }, pano: null };
    }
    // Multi-view 3-panel layout
    const topH = Math.round(h * 0.54);
    const botH = h - topH;
    const leftW = Math.round(w * 0.52);
    const rightW = w - leftW;
    return {
      axial: { x: 0, y: 0, w: leftW, h: topH },
      cross: { x: leftW, y: 0, w: rightW, h: topH },
      pano: { x: 0, y: topH, w, h: botH },
    };
  }

  function drawEmptyPanel(rect, title, subtitle, palette) {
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
    ctx.fillText(subtitle, rect.x + rect.w * 0.5, rect.y + rect.h * 0.5 + 4);
    ctx.restore();
  }

  function drawAxialOverlays(rect, axialTransform, palette) {
    if (!controlPointsMm.length) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();

    // Smooth Catmull-Rom arch curve preview (bounded BEFORE resampling on the main thread)
    if (controlPointsMm.length >= 2) {
      try {
        validateArchControlPoints(controlPointsMm);
        const { samples } = resampleArchSpline3d(controlPointsMm, 1.0, {
          maxLengthMm: LIMITS.maxArchLengthMm,
          maxSamples: LIMITS.maxArchSamples,
        });
        ctx.strokeStyle = palette.accent;
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let i = 0; i < samples.length; i++) {
          const [cx, cy] = worldToAxialCanvas(samples[i].point, axialTransform);
          if (i === 0) ctx.moveTo(cx, cy);
          else ctx.lineTo(cx, cy);
        }
        ctx.stroke();
      } catch {
        // Skip preview when points are transiently collapsed or out of safe bounds
      }
    }

    // Active cross-section perpendicular buccal-lingual plane line on axial view
    const activeSec = reconstruction?.crossSections?.[activeCrossSectionIndex];
    if (activeSec) {
      const halfW = activeSec.widthMm * 0.5;
      const pLingual = [
        activeSec.centerMm[0] - activeSec.normal[0] * halfW,
        activeSec.centerMm[1] - activeSec.normal[1] * halfW,
        activeSec.centerMm[2],
      ];
      const pBuccal = [
        activeSec.centerMm[0] + activeSec.normal[0] * halfW,
        activeSec.centerMm[1] + activeSec.normal[1] * halfW,
        activeSec.centerMm[2],
      ];
      const [lx, ly] = worldToAxialCanvas(pLingual, axialTransform);
      const [bx, by] = worldToAxialCanvas(pBuccal, axialTransform);
      ctx.strokeStyle = palette.warn;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(lx, ly);
      ctx.lineTo(bx, by);
      ctx.stroke();

      ctx.fillStyle = palette.warn;
      ctx.font = "600 10px Inter, system-ui, sans-serif";
      ctx.fillText("B", bx + 4, by + 3);
      ctx.fillText("L", lx + 4, ly + 3);
    }

    // Draggable arch control point handles
    for (let i = 0; i < controlPointsMm.length; i++) {
      const [cx, cy] = worldToAxialCanvas(controlPointsMm[i], axialTransform);
      const isSelected = i === selectedPointIndex;
      ctx.beginPath();
      ctx.arc(cx, cy, isSelected ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = isSelected ? palette.warn : palette.accent;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = palette.bg;
      ctx.stroke();

      ctx.fillStyle = palette.fg;
      ctx.font = "600 10px Inter, system-ui, sans-serif";
      ctx.fillText(`P${i + 1}`, cx + 7, cy - 5);
    }

    // Affine-derived axial anatomical orientation labels (RAS+ convention)
    const axialLabels = deriveAxialOrientationLabels(volume.affine);
    ctx.fillStyle = palette.muted;
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(axialLabels.top, rect.x + rect.w * 0.5, rect.y + 32);
    ctx.fillText(axialLabels.bottom, rect.x + rect.w * 0.5, rect.y + rect.h - 8);
    ctx.textAlign = "left";
    ctx.fillText(axialLabels.left, rect.x + 10, rect.y + rect.h * 0.5);
    ctx.textAlign = "right";
    ctx.fillText(axialLabels.right, rect.x + rect.w - 10, rect.y + rect.h * 0.5);

    ctx.restore();
  }

  function drawPanoramaOverlays(rect, panoTransform, palette) {
    if (!reconstruction) return;
    const { panorama, crossSections } = reconstruction;
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();

    // Tick marks along bottom of panorama for cross-sections
    for (let i = 0; i < crossSections.length; i++) {
      const sec = crossSections[i];
      const frac = panorama.totalLengthMm > 0 ? sec.arcMm / panorama.totalLengthMm : 0;
      const col = frac * (panorama.width - 1);
      const [cx, topY] = panoTransform.toCanvas(col, 0);
      const [, botY] = panoTransform.toCanvas(col, panorama.height - 1);
      const isActive = i === activeCrossSectionIndex;
      if (isActive) {
        ctx.strokeStyle = palette.warn;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(cx, topY);
        ctx.lineTo(cx, botY);
        ctx.stroke();

        ctx.fillStyle = palette.warn;
        ctx.font = "600 11px Inter, system-ui, sans-serif";
        ctx.fillText(`#${i + 1} (${sec.arcMm.toFixed(1)} mm)`, Math.min(rect.x + rect.w - 95, cx + 4), topY + 13);
      } else {
        ctx.strokeStyle = palette.accent;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx, botY - 6);
        ctx.lineTo(cx, botY);
        ctx.stroke();
      }
    }

    // Arch-order-aware panoramic R / L orientation labels
    const panoLabels = derivePanoramaEndLabels(panorama.samples);
    ctx.fillStyle = palette.muted;
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(panoLabels.left, rect.x + 10, rect.y + rect.h - 10);
    ctx.textAlign = "right";
    ctx.fillText(panoLabels.right, rect.x + rect.w - 10, rect.y + rect.h - 10);

    ctx.restore();
  }

  function drawCrossSectionOverlays(rect, crossTransform, sec, palette) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();

    // Arch centerline crosshair inside the buccal-lingual cross-section
    const [midX, midY] = crossTransform.toCanvas((sec.widthPx - 1) * 0.5, (sec.heightPx - 1) * 0.5);
    const [, topY] = crossTransform.toCanvas(0, 0);
    const [, botY] = crossTransform.toCanvas(0, sec.heightPx - 1);
    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(midX, topY);
    ctx.lineTo(midX, botY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Orientation labels: L (Lingual) left, B (Buccal) right, S top, I bottom
    ctx.fillStyle = palette.muted;
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.fillText("L (Lingual)", rect.x + 10, rect.y + rect.h - 10);
    ctx.textAlign = "right";
    ctx.fillText("B (Buccal)", rect.x + rect.w - 10, rect.y + rect.h - 10);
    ctx.textAlign = "center";
    ctx.fillText("S", midX, rect.y + 32);

    // 10 mm physical scale bar
    const tenMmPx = (10 / sec.stepMm) * crossTransform.scaleX;
    if (tenMmPx > 12 && tenMmPx < rect.w * 0.6) {
      const bx = rect.x + rect.w - 14 - tenMmPx;
      const by = rect.y + 30;
      ctx.strokeStyle = palette.fg;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(bx + tenMmPx, by);
      ctx.stroke();
      ctx.fillStyle = palette.fg;
      ctx.font = "600 10px Inter, system-ui, sans-serif";
      ctx.textAlign = "right";
      ctx.fillText("10 mm", rect.x + rect.w - 14, by - 4);
    }

    ctx.restore();
  }

  function readPalette() {
    const base = resolveThemeCanvasColors(canvas);
    const themeBg =
      typeof getComputedStyle === "function"
        ? getComputedStyle(canvas).getPropertyValue("--nd-color-bg").trim()
        : "";
    return themeBg ? { ...base, bg: themeBg } : base;
  }

  function render() {
    const { w, h, dpr } = ensureCanvasSize();
    ctx.save();
    ctx.scale(dpr, dpr);
    const palette = readPalette();
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);

    panels = computePanelRects(w, h);
    transforms = { axial: null, cross: null, pano: null };

    if (!volume) {
      ctx.restore();
      return;
    }

    // 1. Axial panel
    if (panels.axial) {
      const axial = getAxialSlice();
      const worldZ = voxelToWorld(
        volume.affine,
        (volume.dims[0] - 1) * 0.5,
        (volume.dims[1] - 1) * 0.5,
        axialSliceIndex,
      )[2];
      const title = `Axial ${axialSliceIndex + 1}/${volume.dims[2]} · z ${worldZ.toFixed(1)} mm${addPointMode ? " · Click to add pt" : ""}`;
      transforms.axial = drawSliceInPanel(ctx, axial, panels.axial, {
        windowWidth,
        windowCenter: windowLevel,
        zoom,
        panX,
        panY,
        title,
        colors: palette,
      });
      drawAxialOverlays(panels.axial, transforms.axial, palette);
    }

    // 2. Active Cross-section panel
    if (panels.cross) {
      const sec = reconstruction?.crossSections?.[activeCrossSectionIndex];
      if (sec) {
        const sliceObj = {
          width: sec.widthPx,
          height: sec.heightPx,
          spacingX: sec.stepMm,
          spacingY: sec.stepMm,
          data: sec.data,
        };
        const title = `Cross-section #${sec.index + 1}/${reconstruction.crossSections.length} · arc ${sec.arcMm.toFixed(1)} mm (${sec.widthMm}×${sec.heightMm} mm)`;
        transforms.cross = drawSliceInPanel(ctx, sliceObj, panels.cross, {
          windowWidth,
          windowCenter: windowLevel,
          zoom,
          panX: 0,
          panY: 0,
          title,
          colors: palette,
        });
        drawCrossSectionOverlays(panels.cross, transforms.cross, sec, palette);
      } else {
        drawEmptyPanel(
          panels.cross,
          "Cross-section (buccal-lingual)",
          "Click Reconstruct Panorama to generate cross-sections",
          palette,
        );
      }
    }

    // 3. Curved Panorama panel
    if (panels.pano) {
      if (reconstruction) {
        const { panorama, metrics } = reconstruction;
        const wl = computePanoramaDisplayWindow({
          windowWidth,
          windowLevel,
          slabMode: metrics.slabMode,
          slabThicknessMm: metrics.slabThicknessMm,
          stepMm: panorama.stepMm,
        });
        const panoSlice = {
          width: panorama.width,
          height: panorama.height,
          spacingX: panorama.stepMm,
          spacingY: panorama.stepMm,
          data: panorama.data,
        };
        const title = `Curved Panorama · ${metrics.slabMode.toUpperCase()} ${metrics.slabThicknessMm} mm slab · arch ${metrics.totalArchLengthMm.toFixed(1)} mm`;
        transforms.pano = drawSliceInPanel(ctx, panoSlice, panels.pano, {
          windowWidth: wl.windowWidth,
          windowCenter: wl.windowCenter,
          zoom,
          panX: 0,
          panY: 0,
          title,
          colors: palette,
        });
        drawPanoramaOverlays(panels.pano, transforms.pano, palette);
      } else {
        drawEmptyPanel(
          panels.pano,
          "Curved Panorama (OPG)",
          "Adjust arch spline on Axial view, then click Reconstruct Panorama",
          palette,
        );
      }
    }

    ctx.restore();
  }

  function canvasCoords(event) {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  function findHitArchPoint(cx, cy) {
    if (!transforms.axial || !volume) return -1;
    let bestIdx = -1;
    let bestDist = 14;
    for (let i = 0; i < controlPointsMm.length; i++) {
      const [px, py] = worldToAxialCanvas(controlPointsMm[i], transforms.axial);
      const d = Math.hypot(cx - px, cy - py);
      if (d <= bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function selectPanoramaCrossSectionAt(cx) {
    if (!reconstruction || !transforms.pano) return;
    const { panorama, crossSections } = reconstruction;
    const [col] = transforms.pano.toSlice(cx, 0);
    const clampedCol = clamp(col, 0, Math.max(1, panorama.width - 1));
    const targetArc =
      (clampedCol / Math.max(1, panorama.width - 1)) * panorama.totalLengthMm;
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < crossSections.length; i++) {
      const diff = Math.abs(crossSections[i].arcMm - targetArc);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    activeCrossSectionIndex = bestIdx;
    render();
    callbacks.onSelectCrossSection?.(bestIdx);
  }

  function onPointerDown(event) {
    if (locked || !volume) return;
    const [cx, cy] = canvasCoords(event);

    // Check Panoramic panel click/scrub first
    if (pointInRect(cx, cy, panels.pano) && reconstruction && transforms.pano) {
      activePointerId = event.pointerId;
      dragKind = "pano-scrub";
      canvas.setPointerCapture?.(event.pointerId);
      selectPanoramaCrossSectionAt(cx);
      return;
    }

    // Check Axial panel arch point hit or click
    if (pointInRect(cx, cy, panels.axial) && transforms.axial) {
      if (event.button === 1 || event.altKey) {
        activePointerId = event.pointerId;
        dragKind = "pan";
        dragStart = { cx, cy, panX, panY };
        canvas.setPointerCapture?.(event.pointerId);
        return;
      }
      const hitIdx = findHitArchPoint(cx, cy);
      if (hitIdx >= 0) {
        selectedPointIndex = hitIdx;
        activePointerId = event.pointerId;
        dragKind = "arch-point";
        canvas.setPointerCapture?.(event.pointerId);
        render();
        callbacks.onSelectPoint?.(hitIdx, controlPointsMm[hitIdx]);
        return;
      }
      const worldPt = axialCanvasToWorld(cx, cy, transforms.axial);
      if (addPointMode) {
        callbacks.onAddPoint?.(worldPt);
      } else if (controlPointsMm.length > 0) {
        const idx = clamp(selectedPointIndex, 0, controlPointsMm.length - 1);
        activePointerId = event.pointerId;
        dragKind = "arch-point";
        canvas.setPointerCapture?.(event.pointerId);
        callbacks.onMovePoint?.(idx, worldPt);
      }
    }
  }

  function onPointerMove(event) {
    if (!volume) return;
    const [cx, cy] = canvasCoords(event);
    if (activePointerId === event.pointerId && !locked) {
      if (dragKind === "arch-point" && transforms.axial) {
        const worldPt = axialCanvasToWorld(cx, cy, transforms.axial);
        callbacks.onMovePoint?.(selectedPointIndex, worldPt);
        return;
      }
      if (dragKind === "pano-scrub") {
        selectPanoramaCrossSectionAt(cx);
        return;
      }
      if (dragKind === "pan" && dragStart) {
        panX = dragStart.panX + (cx - dragStart.cx);
        panY = dragStart.panY + (cy - dragStart.cy);
        render();
        return;
      }
    }

    // Passive hover readout
    if (pointInRect(cx, cy, panels.axial) && transforms.axial) {
      const worldPt = axialCanvasToWorld(cx, cy, transforms.axial);
      callbacks.onHover?.({
        panel: "axial",
        worldMm: worldPt,
      });
    } else if (pointInRect(cx, cy, panels.pano) && reconstruction && transforms.pano) {
      const [col] = transforms.pano.toSlice(cx, cy);
      const frac = clamp(col / Math.max(1, reconstruction.panorama.width - 1), 0, 1);
      callbacks.onHover?.({
        panel: "panorama",
        arcMm: frac * reconstruction.panorama.totalLengthMm,
      });
    }
  }

  function onPointerUp(event) {
    if (activePointerId === event.pointerId) {
      canvas.releasePointerCapture?.(event.pointerId);
      activePointerId = null;
      dragKind = null;
      dragStart = null;
    }
  }

  function onWheel(event) {
    if (!volume) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoom = clamp(zoom * factor, 0.5, 6);
    render();
  }

  function onKeyDown(event) {
    if (locked || !volume || !controlPointsMm.length) return;
    const step = event.shiftKey ? 2.0 : 0.5;
    let dx = 0;
    let dy = 0;
    if (event.key === "ArrowLeft") dx = -step;
    else if (event.key === "ArrowRight") dx = step;
    else if (event.key === "ArrowUp") dy = step;
    else if (event.key === "ArrowDown") dy = -step;
    else return;
    event.preventDefault();
    const idx = clamp(selectedPointIndex, 0, controlPointsMm.length - 1);
    const cur = controlPointsMm[idx];
    callbacks.onMovePoint?.(idx, [
      Number((cur[0] + dx).toFixed(2)),
      Number((cur[1] + dy).toFixed(2)),
      cur[2],
    ]);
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
    setVolume(vol, initialSliceIndex = null) {
      volume = vol;
      axialSliceCache = null;
      axialSliceIndex =
        initialSliceIndex !== null
          ? clamp(initialSliceIndex, 0, Math.max(0, vol.dims[2] - 1))
          : Math.floor((vol.dims[2] - 1) / 2);
      zoom = 1;
      panX = 0;
      panY = 0;
      render();
    },
    setAxialSlice(index) {
      if (!volume) return;
      axialSliceIndex = clamp(Math.round(index), 0, volume.dims[2] - 1);
      render();
    },
    setControlPoints(points, selectedIdx = null) {
      controlPointsMm = points.map((p) => [...p]);
      if (selectedIdx !== null) {
        selectedPointIndex = clamp(selectedIdx, 0, Math.max(0, controlPointsMm.length - 1));
      } else {
        selectedPointIndex = clamp(selectedPointIndex, 0, Math.max(0, controlPointsMm.length - 1));
      }
      render();
    },
    getSelectedPointIndex() {
      return selectedPointIndex;
    },
    setAddPointMode(enabled) {
      addPointMode = Boolean(enabled);
      render();
    },
    setReconstruction(recon, activeIdx = null) {
      reconstruction = recon;
      if (recon) {
        activeCrossSectionIndex = clamp(
          activeIdx ?? recon.metrics.activeCrossSectionIndex,
          0,
          Math.max(0, recon.crossSections.length - 1),
        );
      } else {
        activeCrossSectionIndex = 0;
      }
      render();
    },
    setActiveCrossSection(index) {
      if (!reconstruction) return;
      activeCrossSectionIndex = clamp(
        Math.round(index),
        0,
        Math.max(0, reconstruction.crossSections.length - 1),
      );
      render();
    },
    setViewMode(mode) {
      viewMode = mode;
      render();
    },
    setWindowLevel(ww, wl) {
      windowWidth = Math.max(10, Number(ww) || 2500);
      windowLevel = Number.isFinite(Number(wl)) ? Number(wl) : 500;
      render();
    },
    zoomBy(factor) {
      zoom = clamp(zoom * factor, 0.5, 6);
      render();
    },
    resetView() {
      zoom = 1;
      panX = 0;
      panY = 0;
      render();
    },
    setLocked(isLocked) {
      locked = Boolean(isLocked);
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
