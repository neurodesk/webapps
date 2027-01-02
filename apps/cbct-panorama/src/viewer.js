// Interactive theme-aware Canvas 2D multi-panel viewer for CBCT Panorama,
// powered by `@neurodesk/dental-core/mprViewer`:
// - Axial slice with editable Catmull-Rom arch spline and active cross-section tick
// - Curved panoramic MPR with click/drag cross-section selection and mm tick scale
// - Active buccal-lingual perpendicular cross-section with orientation & mm ruler
import {
  resampleArchSpline3d,
  voxelToWorld,
} from "@neurodesk/dental-core/volume3d";
import {
  createMprCanvasViewer,
  drawMprMarker,
  drawMprOrientationLabels,
  drawMprPolyline,
  drawMprScaleBar,
  layoutMprPanels,
  worldToOrthoPanel,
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

export function createCbctPanoramaViewer(canvas, callbacks = {}) {
  let controlPointsMm = [];
  let selectedPointIndex = 0;
  let addPointMode = false;
  let reconstruction = null;
  let activeCrossSectionIndex = 0;
  let dragKind = null; // "arch-point" | "pano-scrub" | null

  function worldToAxialCanvas(volume, worldPt, axialTransform) {
    const p = worldToOrthoPanel(volume, "axial", worldPt);
    return axialTransform.toCanvas(p.col, p.row);
  }

  function axialCanvasToWorld(volume, axialSliceIndex, cx, cy, axialTransform) {
    const [nx, ny] = volume.dims;
    const [col, row] = axialTransform.toSlice(cx, cy);
    const fi = clamp(col, 0, nx - 1);
    const fj = clamp(ny - 1 - row, 0, ny - 1);
    return voxelToWorld(volume.affine, fi, fj, axialSliceIndex).map((v) => Number(v.toFixed(2)));
  }

  function drawAxialOverlays(ctx, { rect, transform, volume, palette }) {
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
        const pts = samples.map((s) => worldToAxialCanvas(volume, s.point, transform));
        drawMprPolyline(ctx, pts, palette.accent, { lineWidth: 2 });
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
      const [lx, ly] = worldToAxialCanvas(volume, pLingual, transform);
      const [bx, by] = worldToAxialCanvas(volume, pBuccal, transform);
      drawMprPolyline(ctx, [[lx, ly], [bx, by]], palette.warn, { lineWidth: 2 });

      ctx.fillStyle = palette.warn;
      ctx.font = "600 10px Inter, system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillText("B", bx + 4, by + 3);
      ctx.fillText("L", lx + 4, ly + 3);
    }

    // Draggable arch control point handles
    for (let i = 0; i < controlPointsMm.length; i++) {
      const [cx, cy] = worldToAxialCanvas(volume, controlPointsMm[i], transform);
      const isSelected = i === selectedPointIndex;
      drawMprMarker(ctx, cx, cy, `P${i + 1}`, isSelected ? palette.warn : palette.accent, palette, {
        active: isSelected,
        radius: isSelected ? 6 : 4.5,
      });
    }

    // Affine-derived axial anatomical orientation labels (RAS+ convention)
    drawMprOrientationLabels(ctx, rect, deriveAxialOrientationLabels(volume.affine), palette, {
      topOffset: 32,
      bottomOffset: 8,
      sideOffset: 10,
    });

    ctx.restore();
  }

  function drawPanoramaOverlays(ctx, { rect, transform, palette }) {
    if (!reconstruction) return;
    const { panorama, crossSections } = reconstruction;
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();

    for (let i = 0; i < crossSections.length; i++) {
      const sec = crossSections[i];
      const frac = panorama.totalLengthMm > 0 ? sec.arcMm / panorama.totalLengthMm : 0;
      const col = frac * (panorama.width - 1);
      const [cx, topY] = transform.toCanvas(col, 0);
      const [, botY] = transform.toCanvas(col, panorama.height - 1);
      if (i === activeCrossSectionIndex) {
        drawMprPolyline(ctx, [[cx, topY], [cx, botY]], palette.warn, { lineWidth: 2 });
        ctx.fillStyle = palette.warn;
        ctx.font = "600 11px Inter, system-ui, sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(
          `#${i + 1} (${sec.arcMm.toFixed(1)} mm)`,
          Math.min(rect.x + rect.w - 95, cx + 4),
          topY + 13,
        );
      } else {
        drawMprPolyline(ctx, [[cx, botY - 6], [cx, botY]], palette.accent, { lineWidth: 1 });
      }
    }

    const panoLabels = derivePanoramaEndLabels(panorama.samples);
    ctx.fillStyle = palette.muted;
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    ctx.fillText(panoLabels.left, rect.x + 10, rect.y + rect.h - 10);
    ctx.textAlign = "right";
    ctx.fillText(panoLabels.right, rect.x + rect.w - 10, rect.y + rect.h - 10);

    ctx.restore();
  }

  function drawCrossSectionOverlays(ctx, { rect, transform, palette }, sec) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();

    // Arch centerline crosshair inside the buccal-lingual cross-section
    const [midX] = transform.toCanvas((sec.widthPx - 1) * 0.5, (sec.heightPx - 1) * 0.5);
    const [, topY] = transform.toCanvas(0, 0);
    const [, botY] = transform.toCanvas(0, sec.heightPx - 1);
    drawMprPolyline(ctx, [[midX, topY], [midX, botY]], palette.accent, {
      lineWidth: 1,
      dash: [4, 4],
    });

    // Orientation labels: L (Lingual) left, B (Buccal) right, S top
    ctx.fillStyle = palette.muted;
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    ctx.fillText("L (Lingual)", rect.x + 10, rect.y + rect.h - 10);
    ctx.textAlign = "right";
    ctx.fillText("B (Buccal)", rect.x + rect.w - 10, rect.y + rect.h - 10);
    ctx.textAlign = "center";
    ctx.fillText("S", midX, rect.y + 32);

    // 10 mm physical scale bar at top-right (avoiding bottom-right B orientation label)
    drawMprScaleBar(ctx, { ...rect, h: 48 }, transform.scaleX / sec.stepMm, palette, { barMm: 10 });

    ctx.restore();
  }

  function findHitArchPoint(volume, cx, cy, axialTransform) {
    if (!axialTransform || !volume) return -1;
    let bestIdx = -1;
    let bestDist = 14;
    for (let i = 0; i < controlPointsMm.length; i++) {
      const [px, py] = worldToAxialCanvas(volume, controlPointsMm[i], axialTransform);
      const d = Math.hypot(cx - px, cy - py);
      if (d <= bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function selectPanoramaCrossSectionAt(cx, panoTransform, api) {
    if (!reconstruction || !panoTransform) return;
    const { panorama, crossSections } = reconstruction;
    const [col] = panoTransform.toSlice(cx, 0);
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
    api.render();
    callbacks.onSelectCrossSection?.(bestIdx);
  }

  const viewer = createMprCanvasViewer(canvas, {
    windowWidth: 2500,
    windowCenter: 500,
    zoomRange: [0.5, 6],
    wheelMode: "zoom",
    panButtons: "alt-or-aux",
    showCrosshairs: false,
    syncSlicesOnPick: false,
    minWidth: 1,
    minHeight: 1,
    getPanels: ({ volume, slices, viewMode, windowWidth, windowCenter, w, h }) => {
      if (!volume) return [];
      let axialRect = null;
      let crossRect = null;
      let panoRect = null;
      if (viewMode === "axial") {
        axialRect = layoutMprPanels(w, h, "single").main;
      } else if (viewMode === "panorama") {
        panoRect = layoutMprPanels(w, h, "single").main;
      } else if (viewMode === "cross-section") {
        crossRect = layoutMprPanels(w, h, "single").main;
      } else {
        const rects = layoutMprPanels(w, h, "two-top-one-bottom");
        axialRect = rects.topLeft;
        crossRect = rects.topRight;
        panoRect = rects.bottom;
      }

      const specs = [];
      if (axialRect) {
        const worldZ = voxelToWorld(
          volume.affine,
          (volume.dims[0] - 1) * 0.5,
          (volume.dims[1] - 1) * 0.5,
          slices.axial,
        )[2];
        specs.push({
          id: "axial",
          plane: "axial",
          rect: axialRect,
          sliceIndex: slices.axial,
          showCrosshair: false,
          title: `Axial ${slices.axial + 1}/${volume.dims[2]} · z ${worldZ.toFixed(1)} mm${addPointMode ? " · Click to add pt" : ""}`,
          drawOverlay: drawAxialOverlays,
        });
      }

      if (crossRect) {
        const sec = reconstruction?.crossSections?.[activeCrossSectionIndex];
        if (sec) {
          specs.push({
            id: "cross",
            rect: crossRect,
            slice: {
              width: sec.widthPx,
              height: sec.heightPx,
              spacingX: sec.stepMm,
              spacingY: sec.stepMm,
              data: sec.data,
            },
            allowPan: false,
            title: `Cross-section #${sec.index + 1}/${reconstruction.crossSections.length} · arc ${sec.arcMm.toFixed(1)} mm (${sec.widthMm}×${sec.heightMm} mm)`,
            drawOverlay: (ctx, panel) => drawCrossSectionOverlays(ctx, panel, sec),
          });
        } else {
          specs.push({
            id: "cross",
            rect: crossRect,
            placeholder: {
              title: "Cross-section (buccal-lingual)",
              subtitle: "Click Reconstruct Panorama to generate cross-sections",
            },
          });
        }
      }

      if (panoRect) {
        if (reconstruction) {
          const { panorama, metrics } = reconstruction;
          const wl = computePanoramaDisplayWindow({
            windowWidth,
            windowLevel: windowCenter,
            slabMode: metrics.slabMode,
            slabThicknessMm: metrics.slabThicknessMm,
            stepMm: panorama.stepMm,
          });
          specs.push({
            id: "pano",
            rect: panoRect,
            slice: {
              width: panorama.width,
              height: panorama.height,
              spacingX: panorama.stepMm,
              spacingY: panorama.stepMm,
              data: panorama.data,
            },
            windowWidth: wl.windowWidth,
            windowCenter: wl.windowCenter,
            allowPan: false,
            title: `Curved Panorama · ${metrics.slabMode.toUpperCase()} ${metrics.slabThicknessMm} mm slab · arch ${metrics.totalArchLengthMm.toFixed(1)} mm`,
            drawOverlay: drawPanoramaOverlays,
          });
        } else {
          specs.push({
            id: "pano",
            rect: panoRect,
            placeholder: {
              title: "Curved Panorama (OPG)",
              subtitle: "Adjust arch spline on Axial view, then click Reconstruct Panorama",
            },
          });
        }
      }

      return specs;
    },
    onPointerDown: (hit, api, event) => {
      const volume = api.getVolume();
      if (!volume) return false;
      if (hit.id === "pano" && reconstruction && hit.transform) {
        dragKind = "pano-scrub";
        selectPanoramaCrossSectionAt(hit.cx, hit.transform, api);
        return true;
      }
      if (hit.id === "axial" && hit.transform && event.button === 0) {
        const hitIdx = findHitArchPoint(volume, hit.cx, hit.cy, hit.transform);
        if (hitIdx >= 0) {
          selectedPointIndex = hitIdx;
          dragKind = "arch-point";
          api.render();
          callbacks.onSelectPoint?.(hitIdx, controlPointsMm[hitIdx]);
          return true;
        }
        const worldPt = axialCanvasToWorld(
          volume,
          api.getSlices().axial,
          hit.cx,
          hit.cy,
          hit.transform,
        );
        if (addPointMode) {
          dragKind = null;
          callbacks.onAddPoint?.(worldPt);
          return true;
        }
        if (controlPointsMm.length > 0) {
          selectedPointIndex = clamp(selectedPointIndex, 0, controlPointsMm.length - 1);
          dragKind = "arch-point";
          callbacks.onMovePoint?.(selectedPointIndex, worldPt);
          return true;
        }
      }
      return false;
    },
    onPointerMove: (cx, cy, _event, api) => {
      const volume = api.getVolume();
      if (!volume) return;
      if (dragKind === "arch-point") {
        const axialEntry = api.getLayout().find((p) => p.id === "axial");
        if (axialEntry?.transform) {
          const worldPt = axialCanvasToWorld(
            volume,
            api.getSlices().axial,
            cx,
            cy,
            axialEntry.transform,
          );
          callbacks.onMovePoint?.(selectedPointIndex, worldPt);
        }
      } else if (dragKind === "pano-scrub") {
        const panoEntry = api.getLayout().find((p) => p.id === "pano");
        if (panoEntry?.transform) {
          selectPanoramaCrossSectionAt(cx, panoEntry.transform, api);
        }
      }
    },
    onPointerUp: () => {
      dragKind = null;
    },
    onHover: (hit) => {
      const volume = viewer.getVolume();
      if (!volume) return;
      if (hit.id === "axial" && hit.transform) {
        callbacks.onHover?.({
          panel: "axial",
          worldMm: axialCanvasToWorld(volume, viewer.getSlices().axial, hit.cx, hit.cy, hit.transform),
        });
      } else if (hit.id === "pano" && reconstruction && hit.transform) {
        const [col] = hit.transform.toSlice(hit.cx, hit.cy);
        const frac = clamp(col / Math.max(1, reconstruction.panorama.width - 1), 0, 1);
        callbacks.onHover?.({
          panel: "panorama",
          arcMm: frac * reconstruction.panorama.totalLengthMm,
        });
      }
    },
    onKeyDown: (event) => {
      if (!controlPointsMm.length) return false;
      const step = event.shiftKey ? 2.0 : 0.5;
      let dx = 0;
      let dy = 0;
      if (event.key === "ArrowLeft") dx = -step;
      else if (event.key === "ArrowRight") dx = step;
      else if (event.key === "ArrowUp") dy = step;
      else if (event.key === "ArrowDown") dy = -step;
      else return false;
      event.preventDefault();
      const idx = clamp(selectedPointIndex, 0, controlPointsMm.length - 1);
      const cur = controlPointsMm[idx];
      callbacks.onMovePoint?.(idx, [
        Number((cur[0] + dx).toFixed(2)),
        Number((cur[1] + dy).toFixed(2)),
        cur[2],
      ]);
      return true;
    },
  });

  viewer.setViewMode("all");

  return {
    setVolume(vol, initialSliceIndex = null) {
      viewer.setVolume(vol, {
        slices: initialSliceIndex !== null ? { axial: initialSliceIndex } : null,
        notify: false,
      });
    },
    setAxialSlice(index) {
      viewer.setSlice("axial", index);
    },
    setControlPoints(points, selectedIdx = null) {
      controlPointsMm = points.map((p) => [...p]);
      if (selectedIdx !== null) {
        selectedPointIndex = clamp(selectedIdx, 0, Math.max(0, controlPointsMm.length - 1));
      } else {
        selectedPointIndex = clamp(selectedPointIndex, 0, Math.max(0, controlPointsMm.length - 1));
      }
      viewer.render();
    },
    getSelectedPointIndex() {
      return selectedPointIndex;
    },
    setAddPointMode(enabled) {
      addPointMode = Boolean(enabled);
      viewer.render();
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
      viewer.render();
    },
    setActiveCrossSection(index) {
      if (!reconstruction) return;
      activeCrossSectionIndex = clamp(
        Math.round(index),
        0,
        Math.max(0, reconstruction.crossSections.length - 1),
      );
      viewer.render();
    },
    setViewMode(mode) {
      viewer.setViewMode(mode);
    },
    setWindowLevel(ww, wl) {
      viewer.setWindowLevel({
        width: Math.max(10, Number(ww) || 2500),
        center: Number.isFinite(Number(wl)) ? Number(wl) : 500,
      });
    },
    zoomBy(factor) {
      viewer.zoomBy(factor);
    },
    resetView() {
      viewer.resetView();
    },
    setLocked(isLocked) {
      viewer.setLocked(isLocked);
    },
    render: viewer.render,
    destroy: viewer.destroy,
  };
}
