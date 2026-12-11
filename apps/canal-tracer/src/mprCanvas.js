// Theme-aware interactive 3-panel MPR (Axial / Sagittal / Coronal) canvas renderer
// and deterministic frozen-snapshot PNG renderer for Mandibular Canal Tracer.
import {
  extractOrthoSlice,
  sampleVolumeTrilinear,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import {
  canvasToPngBytes,
  drawSliceInPanel,
  resolveThemeCanvasColors,
} from "@neurodesk/dental-core/mprViewer";
import { DEFAULTS } from "./config.js";

const PLANES = ["axial", "sagittal", "coronal"];

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function getThemePalette(canvas) {
  const base = resolveThemeCanvasColors(canvas);
  if (typeof window !== "undefined" && typeof getComputedStyle === "function") {
    const cs = getComputedStyle(document.documentElement);
    const bg = cs.getPropertyValue("--nd-color-bg").trim();
    if (bg) return { ...base, bg };
  }
  return base;
}

export function extractMaskOrthoSlice(mask, dims, plane, index) {
  if (!mask) return null;
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  if (plane === "axial") {
    const k = clamp(Math.round(index), 0, nz - 1);
    const out = new Uint8Array(nx * ny);
    const base = k * xy;
    for (let j = 0; j < ny; j++) {
      const srcRow = (ny - 1 - j) * nx;
      const dstRow = j * nx;
      for (let i = 0; i < nx; i++) {
        out[dstRow + i] = mask[base + srcRow + i];
      }
    }
    return out;
  }
  if (plane === "coronal") {
    const j = clamp(Math.round(index), 0, ny - 1);
    const out = new Uint8Array(nx * nz);
    for (let k = 0; k < nz; k++) {
      const srcZ = (nz - 1 - k) * xy + j * nx;
      const dstRow = k * nx;
      for (let i = 0; i < nx; i++) {
        out[dstRow + i] = mask[srcZ + i];
      }
    }
    return out;
  }
  const i = clamp(Math.round(index), 0, nx - 1);
  const out = new Uint8Array(ny * nz);
  for (let k = 0; k < nz; k++) {
    const srcZ = (nz - 1 - k) * xy;
    const dstRow = k * ny;
    for (let j = 0; j < ny; j++) {
      out[dstRow + j] = mask[srcZ + j * nx + i];
    }
  }
  return out;
}

function voxelToPanelCoords(plane, fi, fj, fk, dims, spacing, curSlices) {
  const [, ny, nz] = dims;
  if (plane === "axial") {
    return {
      col: fi + 0.5,
      row: ny - 1 - fj + 0.5,
      deltaMm: Math.abs(fk - curSlices.axial) * spacing[2],
    };
  }
  if (plane === "sagittal") {
    return {
      col: fj + 0.5,
      row: nz - 1 - fk + 0.5,
      deltaMm: Math.abs(fi - curSlices.sagittal) * spacing[0],
    };
  }
  return {
    col: fi + 0.5,
    row: nz - 1 - fk + 0.5,
    deltaMm: Math.abs(fj - curSlices.coronal) * spacing[1],
  };
}

function panelCoordsToVoxel(plane, col, row, dims, curSlices) {
  const [nx, ny, nz] = dims;
  if (plane === "axial") {
    return [
      clamp(col - 0.5, 0, nx - 1),
      clamp(ny - 1 - (row - 0.5), 0, ny - 1),
      curSlices.axial,
    ];
  }
  if (plane === "sagittal") {
    return [
      curSlices.sagittal,
      clamp(col - 0.5, 0, ny - 1),
      clamp(nz - 1 - (row - 0.5), 0, nz - 1),
    ];
  }
  return [
    clamp(col - 0.5, 0, nx - 1),
    curSlices.coronal,
    clamp(nz - 1 - (row - 0.5), 0, nz - 1),
  ];
}

function computePanelRects(width, height) {
  if (width >= 600) {
    const panelW = Math.floor(width / 3);
    return {
      axial: { x: 0, y: 0, w: panelW, h: height },
      sagittal: { x: panelW, y: 0, w: panelW, h: height },
      coronal: { x: panelW * 2, y: 0, w: width - panelW * 2, h: height },
    };
  }
  const topH = Math.floor(height * 0.5);
  const botH = height - topH;
  const halfW = Math.floor(width * 0.5);
  return {
    axial: { x: 0, y: 0, w: width, h: topH },
    sagittal: { x: 0, y: topH, w: halfW, h: botH },
    coronal: { x: halfW, y: topH, w: width - halfW, h: botH },
  };
}

function drawSeedMarker(ctx, cx, cy, label, color, nearSlice, palette) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, nearSlice ? 5 : 4, 0, Math.PI * 2);
  if (nearSlice) {
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = palette.bg;
    ctx.stroke();
  } else {
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  ctx.fillStyle = color;
  ctx.fillText(label, cx + 7, cy - 5);
  ctx.restore();
}

function drawPanelAnnotations(
  ctx,
  plane,
  rect,
  transform,
  volume,
  slices,
  { seeds, profile, rootApexClearance, palette },
) {
  const { dims, spacing, invAffine } = volume;
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();

  // Synchronized 3D crosshair lines
  const cross = voxelToPanelCoords(
    plane,
    slices.sagittal,
    slices.coronal,
    slices.axial,
    dims,
    spacing,
    slices,
  );
  const [crossX, crossY] = transform.toCanvas(cross.col, cross.row);
  ctx.strokeStyle = palette.info;
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(rect.x, crossY);
  ctx.lineTo(rect.x + rect.w, crossY);
  ctx.moveTo(crossX, rect.y);
  ctx.lineTo(crossX, rect.y + rect.h);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;

  // Traced canal centerline projection (full dashed path + highlighted in-plane segments)
  if (Array.isArray(profile) && profile.length >= 2) {
    const projected = profile.map((st) => {
      const [fi, fj, fk] = worldToVoxel(
        invAffine,
        st.pointMm[0],
        st.pointMm[1],
        st.pointMm[2],
      );
      const p = voxelToPanelCoords(plane, fi, fj, fk, dims, spacing, slices);
      const [cx, cy] = transform.toCanvas(p.col, p.row);
      return { cx, cy, deltaMm: p.deltaMm };
    });

    // Full 3D projection (subtle dashed)
    ctx.strokeStyle = palette.warn;
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.45;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    projected.forEach((pt, idx) => {
      if (idx === 0) ctx.moveTo(pt.cx, pt.cy);
      else ctx.lineTo(pt.cx, pt.cy);
    });
    ctx.stroke();
    ctx.setLineDash([]);

    // In-plane highlight (within ±2.5 mm of active slice)
    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = 2.5;
    ctx.globalAlpha = 0.95;
    ctx.beginPath();
    let drawing = false;
    for (let i = 0; i < projected.length; i++) {
      const pt = projected[i];
      if (pt.deltaMm <= 2.5) {
        if (!drawing) {
          ctx.moveTo(pt.cx, pt.cy);
          drawing = true;
        } else {
          ctx.lineTo(pt.cx, pt.cy);
        }
      } else {
        drawing = false;
      }
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Optional root-apex clearance line to closest canal point
  if (rootApexClearance?.rootApexMm && rootApexClearance?.closestCenterlineMm) {
    const [ai, aj, ak] = worldToVoxel(invAffine, ...rootApexClearance.rootApexMm);
    const [ci, cj, ck] = worldToVoxel(invAffine, ...rootApexClearance.closestCenterlineMm);
    const pa = voxelToPanelCoords(plane, ai, aj, ak, dims, spacing, slices);
    const pc = voxelToPanelCoords(plane, ci, cj, ck, dims, spacing, slices);
    const [ax, ay] = transform.toCanvas(pa.col, pa.row);
    const [bx, by] = transform.toCanvas(pc.col, pc.row);
    ctx.strokeStyle = palette.danger;
    ctx.lineWidth = 1.75;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.fillStyle = palette.danger;
    const clearanceLabel =
      rootApexClearance.wallClearanceMm !== null
        ? `${rootApexClearance.wallClearanceMm.toFixed(1)} mm`
        : `${rootApexClearance.centerlineDistanceMm.toFixed(1)} mm (CL)`;
    ctx.fillText(clearanceLabel, (ax + bx) * 0.5 + 4, (ay + by) * 0.5 - 4);
  }

  // Placed seed markers (MF = Mandibular Foramen, MnF = Mental Foramen, RA = Root Apex)
  const seedSpecs = [
    { key: "startMm", label: "MF", color: palette.accent },
    { key: "endMm", label: "MnF", color: palette.warn },
    { key: "rootApexMm", label: "RA", color: palette.danger },
  ];
  for (const spec of seedSpecs) {
    const pt = seeds?.[spec.key];
    if (!pt) continue;
    const [fi, fj, fk] = worldToVoxel(invAffine, pt[0], pt[1], pt[2]);
    const p = voxelToPanelCoords(plane, fi, fj, fk, dims, spacing, slices);
    const [cx, cy] = transform.toCanvas(p.col, p.row);
    drawSeedMarker(ctx, cx, cy, spec.label, spec.color, p.deltaMm <= 2.5, palette);
  }

  ctx.restore();
}

/**
 * Render a deterministic 3-panel annotated MPR snapshot PNG from a frozen run snapshot.
 */
export function renderMprSnapshotPng({
  volume,
  seeds,
  profile,
  mask,
  rootApexClearance,
  windowWidth = DEFAULTS.windowWidth,
  windowCenter = DEFAULTS.windowCenter,
  invert = false,
  slices = null,
}) {
  const width = 1200;
  const height = 420;
  const offscreen =
    typeof document !== "undefined"
      ? Object.assign(document.createElement("canvas"), { width, height })
      : new OffscreenCanvas(width, height);
  const ctx = offscreen.getContext("2d");
  const palette = getThemePalette(offscreen);

  // Pick informative slice indices centered on traced canal midpoint (or root apex if present)
  let snapSlices = slices;
  if (!snapSlices) {
    const focusPt =
      rootApexClearance?.closestCenterlineMm ||
      profile?.[Math.floor(profile.length / 2)]?.pointMm ||
      seeds?.startMm ||
      voxelToWorld(
        volume.affine,
        Math.floor(volume.dims[0] / 2),
        Math.floor(volume.dims[1] / 2),
        Math.floor(volume.dims[2] / 2),
      );
    const [fi, fj, fk] = worldToVoxel(volume.invAffine, focusPt[0], focusPt[1], focusPt[2]);
    snapSlices = {
      sagittal: clamp(Math.round(fi), 0, volume.dims[0] - 1),
      coronal: clamp(Math.round(fj), 0, volume.dims[1] - 1),
      axial: clamp(Math.round(fk), 0, volume.dims[2] - 1),
    };
  }

  const rects = computePanelRects(width, height);
  const titles = {
    axial: `Axial Z ${snapSlices.axial + 1}/${volume.dims[2]}`,
    sagittal: `Sagittal X ${snapSlices.sagittal + 1}/${volume.dims[0]}`,
    coronal: `Coronal Y ${snapSlices.coronal + 1}/${volume.dims[1]}`,
  };

  for (const plane of PLANES) {
    const idx = snapSlices[plane];
    const slice = extractOrthoSlice(volume, plane, idx);
    const maskSlice = extractMaskOrthoSlice(mask, volume.dims, plane, idx);
    const transform = drawSliceInPanel(ctx, slice, rects[plane], {
      windowWidth,
      windowCenter,
      maskData: maskSlice,
      maskColor: [34, 197, 94, 130],
      invert,
      title: titles[plane],
      colors: palette,
    });
    drawPanelAnnotations(ctx, plane, rects[plane], transform, volume, snapSlices, {
      seeds,
      profile,
      rootApexClearance,
      palette,
    });
  }

  return canvasToPngBytes(offscreen);
}

/**
 * Interactive 3-panel MPR viewer mounted on a single HTMLCanvasElement.
 */
export function createMprCanvasViewer(
  canvas,
  { getState, onSliceChange, onPickWorldMm, onHover } = {},
) {
  let volume = null;
  let slices = { axial: 0, sagittal: 0, coronal: 0 };
  let zoom = 1;
  let pan = { axial: [0, 0], sagittal: [0, 0], coronal: [0, 0] };
  let windowWidth = DEFAULTS.windowWidth;
  let windowCenter = DEFAULTS.windowCenter;
  let invert = false;
  let lastLayouts = {};
  let dragState = null;

  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.max(300, Math.round(rect.width * dpr));
    const targetH = Math.max(220, Math.round(rect.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    return { w: rect.width || 600, h: rect.height || 360, dpr };
  }

  function render() {
    const { w, h, dpr } = resizeCanvas();
    const ctx = canvas.getContext("2d");
    const palette = getThemePalette(canvas);

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);

    if (!volume) {
      ctx.restore();
      lastLayouts = {};
      return;
    }

    const appState = getState?.() || {};
    const rects = computePanelRects(w, h);
    const titles = {
      axial: `Axial Z ${slices.axial + 1}/${volume.dims[2]}`,
      sagittal: `Sagittal X ${slices.sagittal + 1}/${volume.dims[0]}`,
      coronal: `Coronal Y ${slices.coronal + 1}/${volume.dims[1]}`,
    };

    const nextLayouts = {};
    for (const plane of PLANES) {
      const idx = slices[plane];
      const slice = extractOrthoSlice(volume, plane, idx);
      const maskSlice = extractMaskOrthoSlice(appState.mask, volume.dims, plane, idx);
      const [px, py] = pan[plane];
      const transform = drawSliceInPanel(ctx, slice, rects[plane], {
        windowWidth,
        windowCenter,
        maskData: maskSlice,
        maskColor: [34, 197, 94, 130],
        invert,
        zoom,
        panX: px,
        panY: py,
        title: titles[plane],
        colors: palette,
      });
      drawPanelAnnotations(ctx, plane, rects[plane], transform, volume, slices, {
        seeds: appState.seeds,
        profile: appState.profile,
        rootApexClearance: appState.rootApexClearance,
        palette,
      });
      nextLayouts[plane] = { rect: rects[plane], transform };
    }
    lastLayouts = nextLayouts;
    ctx.restore();
  }

  function hitTestPanel(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const cx = clientX - rect.left;
    const cy = clientY - rect.top;
    for (const plane of PLANES) {
      const entry = lastLayouts[plane];
      if (!entry) continue;
      const r = entry.rect;
      if (cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h) {
        return { plane, cx, cy, ...entry };
      }
    }
    return null;
  }

  function handlePointerDown(event) {
    if (!volume) return;
    const hit = hitTestPanel(event.clientX, event.clientY);
    if (!hit) return;

    // Shift-drag or middle/right button pans the panel
    if (event.shiftKey || event.button === 1 || event.button === 2) {
      event.preventDefault();
      canvas.setPointerCapture?.(event.pointerId);
      dragState = {
        pointerId: event.pointerId,
        plane: hit.plane,
        startX: hit.cx,
        startY: hit.cy,
        origPan: [...pan[hit.plane]],
      };
      return;
    }

    if (event.button !== 0) return;
    const [col, row] = hit.transform.toSlice(hit.cx, hit.cy);
    const vox = panelCoordsToVoxel(hit.plane, col, row, volume.dims, slices);
    const nextSlices = {
      sagittal: clamp(Math.round(vox[0]), 0, volume.dims[0] - 1),
      coronal: clamp(Math.round(vox[1]), 0, volume.dims[1] - 1),
      axial: clamp(Math.round(vox[2]), 0, volume.dims[2] - 1),
    };
    slices = nextSlices;
    onSliceChange?.({ ...slices });
    const worldMm = voxelToWorld(volume.affine, vox[0], vox[1], vox[2]);
    onPickWorldMm?.({ plane: hit.plane, voxel: vox, worldMm });
    render();
  }

  function handlePointerMove(event) {
    if (!volume) return;
    if (dragState && event.pointerId === dragState.pointerId) {
      const rect = canvas.getBoundingClientRect();
      const cx = event.clientX - rect.left;
      const cy = event.clientY - rect.top;
      pan[dragState.plane] = [
        dragState.origPan[0] + (cx - dragState.startX),
        dragState.origPan[1] + (cy - dragState.startY),
      ];
      render();
      return;
    }
    const hit = hitTestPanel(event.clientX, event.clientY);
    if (!hit) return;
    const [col, row] = hit.transform.toSlice(hit.cx, hit.cy);
    const vox = panelCoordsToVoxel(hit.plane, col, row, volume.dims, slices);
    const worldMm = voxelToWorld(volume.affine, vox[0], vox[1], vox[2]);
    const greyValue = sampleVolumeTrilinear(volume, vox[0], vox[1], vox[2]);
    onHover?.({ plane: hit.plane, voxel: vox, worldMm, greyValue });
  }

  function handlePointerUp(event) {
    if (dragState && event.pointerId === dragState.pointerId) {
      canvas.releasePointerCapture?.(event.pointerId);
      dragState = null;
    }
  }

  function handleWheel(event) {
    if (!volume) return;
    const hit = hitTestPanel(event.clientX, event.clientY);
    if (!hit) return;
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
      zoom = clamp(zoom * factor, 0.5, 4.0);
      render();
      return;
    }
    const maxMap = {
      axial: volume.dims[2] - 1,
      sagittal: volume.dims[0] - 1,
      coronal: volume.dims[1] - 1,
    };
    const delta = event.deltaY > 0 ? 1 : -1;
    slices[hit.plane] = clamp(slices[hit.plane] + delta, 0, maxMap[hit.plane]);
    onSliceChange?.({ ...slices });
    render();
  }

  canvas.addEventListener("pointerdown", handlePointerDown);
  canvas.addEventListener("pointermove", handlePointerMove);
  canvas.addEventListener("pointerup", handlePointerUp);
  canvas.addEventListener("pointercancel", handlePointerUp);
  canvas.addEventListener("wheel", handleWheel, { passive: false });

  const resizeObserver =
    typeof ResizeObserver === "function" ? new ResizeObserver(() => render()) : null;
  resizeObserver?.observe(canvas);

  const themeObserver =
    typeof MutationObserver === "function"
      ? new MutationObserver(() => render())
      : null;
  themeObserver?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-neurodesk-theme", "data-theme", "class"],
  });

  return {
    setVolume(nextVol, focusWorldMm = null) {
      volume = nextVol;
      zoom = 1;
      pan = { axial: [0, 0], sagittal: [0, 0], coronal: [0, 0] };
      if (volume) {
        if (focusWorldMm) {
          const [fi, fj, fk] = worldToVoxel(
            volume.invAffine,
            focusWorldMm[0],
            focusWorldMm[1],
            focusWorldMm[2],
          );
          slices = {
            sagittal: clamp(Math.round(fi), 0, volume.dims[0] - 1),
            coronal: clamp(Math.round(fj), 0, volume.dims[1] - 1),
            axial: clamp(Math.round(fk), 0, volume.dims[2] - 1),
          };
        } else {
          slices = {
            sagittal: Math.floor(volume.dims[0] / 2),
            coronal: Math.floor(volume.dims[1] / 2),
            axial: Math.floor(volume.dims[2] / 2),
          };
        }
        onSliceChange?.({ ...slices });
      }
      render();
    },
    focusWorldMm(ptMm) {
      if (!volume || !ptMm) return;
      const [fi, fj, fk] = worldToVoxel(volume.invAffine, ptMm[0], ptMm[1], ptMm[2]);
      slices = {
        sagittal: clamp(Math.round(fi), 0, volume.dims[0] - 1),
        coronal: clamp(Math.round(fj), 0, volume.dims[1] - 1),
        axial: clamp(Math.round(fk), 0, volume.dims[2] - 1),
      };
      onSliceChange?.({ ...slices });
      render();
    },
    setSlice(plane, index) {
      if (!volume || !PLANES.includes(plane)) return;
      const maxMap = {
        axial: volume.dims[2] - 1,
        sagittal: volume.dims[0] - 1,
        coronal: volume.dims[1] - 1,
      };
      slices[plane] = clamp(Math.round(index), 0, maxMap[plane]);
      render();
    },
    getSlices() {
      return { ...slices };
    },
    setWindowLevel({ width, center, inverted }) {
      if (Number.isFinite(width) && width > 0) windowWidth = width;
      if (Number.isFinite(center)) windowCenter = center;
      if (typeof inverted === "boolean") invert = inverted;
      render();
    },
    getWindowLevel() {
      return { width: windowWidth, center: windowCenter, inverted: invert };
    },
    zoomBy(factor) {
      zoom = clamp(zoom * factor, 0.5, 4.0);
      render();
    },
    resetView() {
      zoom = 1;
      pan = { axial: [0, 0], sagittal: [0, 0], coronal: [0, 0] };
      render();
    },
    render,
    destroy() {
      canvas.removeEventListener("pointerdown", handlePointerDown);
      canvas.removeEventListener("pointermove", handlePointerMove);
      canvas.removeEventListener("pointerup", handlePointerUp);
      canvas.removeEventListener("pointercancel", handlePointerUp);
      canvas.removeEventListener("wheel", handleWheel);
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
    },
  };
}
