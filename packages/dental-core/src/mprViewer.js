/**
 * Theme-aware Canvas 2D slice renderer, multi-panel MPR layout/drawing helpers,
 * and interactive multi-panel CBCT MPR canvas viewer (`createMprCanvasViewer`).
 *
 * Supports window/level grayscale display, tinted binary/dual/multi-class mask
 * overlays, touch-safe interactive pan/zoom/pinch/slice-scroll/hit-testing,
 * crosshair synchronization, custom overlay/panel hooks, and snapshot PNG export.
 */

import { encodeRgbaToPng } from './raster.js';
import {
  extractAnatomicalSlice,
  extractOrthoSlice,
  sampleVolumeTrilinear,
  voxelToWorld,
  worldToVoxel,
} from './volume3d.js';

export { encodeRgbaToPng };

const ORTHO_PLANES = ['axial', 'sagittal', 'coronal'];

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function pointInRect(px, py, rect) {
  return Boolean(rect && px >= rect.x && px <= rect.x + rect.w && py >= rect.y && py <= rect.y + rect.h);
}

export function windowLevelByte(val, windowWidth, windowCenter) {
  const ww = Math.max(1, Number(windowWidth) || 2000);
  const wc = Number.isFinite(windowCenter) ? windowCenter : 400;
  const lo = wc - ww * 0.5;
  const t = (val - lo) / ww;
  if (t <= 0) return 0;
  if (t >= 1) return 255;
  return Math.round(t * 255);
}

/**
 * Convert a 2D Float32Array slice (optionally with binary mask, secondary mask,
 * or multi-class integer label overlay) into an RGBA Uint8ClampedArray.
 */
export function sliceToRgba(sliceData, width, height, {
  windowWidth = 2200,
  windowCenter = 400,
  maskData = null,
  maskColor = [45, 212, 191, 120],
  secondaryMaskData = null,
  secondaryMaskColor = [245, 158, 11, 175],
  labelData = null,
  labelPalette = null,
  invert = false,
} = {}) {
  const n = width * height;
  const rgba = new Uint8ClampedArray(n * 4);
  const alpha = maskColor[3] / 255;
  const invAlpha = 1 - alpha;
  const secAlpha = secondaryMaskColor[3] / 255;
  const invSecAlpha = 1 - secAlpha;
  for (let i = 0; i < n; i++) {
    let g = windowLevelByte(sliceData[i], windowWidth, windowCenter);
    if (invert) g = 255 - g;
    let r = g;
    let gr = g;
    let b = g;
    if (maskData && maskData[i]) {
      r = Math.round(r * invAlpha + maskColor[0] * alpha);
      gr = Math.round(gr * invAlpha + maskColor[1] * alpha);
      b = Math.round(b * invAlpha + maskColor[2] * alpha);
    }
    if (secondaryMaskData && secondaryMaskData[i]) {
      r = Math.round(r * invSecAlpha + secondaryMaskColor[0] * secAlpha);
      gr = Math.round(gr * invSecAlpha + secondaryMaskColor[1] * secAlpha);
      b = Math.round(b * invSecAlpha + secondaryMaskColor[2] * secAlpha);
    }
    if (labelData && labelPalette) {
      const cls = labelData[i];
      const entry = cls > 0 ? labelPalette[cls - 1] : null;
      const col = Array.isArray(entry) ? entry : entry?.rgba;
      if (col) {
        const la = (col[3] ?? 140) / 255;
        const invL = 1 - la;
        r = Math.round(r * invL + col[0] * la);
        gr = Math.round(gr * invL + col[1] * la);
        b = Math.round(b * invL + col[2] * la);
      }
    }
    const o = i * 4;
    rgba[o] = r;
    rgba[o + 1] = gr;
    rgba[o + 2] = b;
    rgba[o + 3] = 255;
  }
  return rgba;
}

/**
 * Extract an orthogonal 2D slice from a flat Uint8Array 3D mask matching
 * `extractOrthoSlice` row orientation (anterior/superior at top).
 */
export function extractMaskOrthoSlice(mask, dims, plane, index) {
  if (!mask || !mask.length || !dims) return null;
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  if (plane === 'axial') {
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
  if (plane === 'coronal') {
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

/**
 * Project a continuous voxel index (fi, fj, fk) onto an orthogonal slice panel's
 * (col, row) coordinates and distance from the current displayed slice.
 */
export function projectVoxelToOrthoPanel(plane, fi, fj, fk, dims, spacing = [1, 1, 1], curSlices = null) {
  const [, ny, nz] = dims;
  if (plane === 'axial') {
    const deltaVox = curSlices ? Math.abs(fk - curSlices.axial) : 0;
    return { col: fi, row: ny - 1 - fj, deltaVox, deltaMm: deltaVox * (spacing[2] || 1) };
  }
  if (plane === 'sagittal') {
    const deltaVox = curSlices ? Math.abs(fi - curSlices.sagittal) : 0;
    return { col: fj, row: nz - 1 - fk, deltaVox, deltaMm: deltaVox * (spacing[0] || 1) };
  }
  const deltaVox = curSlices ? Math.abs(fj - curSlices.coronal) : 0;
  return { col: fi, row: nz - 1 - fk, deltaVox, deltaMm: deltaVox * (spacing[1] || 1) };
}

/**
 * Project a world RAS point (mm) onto an orthogonal slice panel.
 */
export function worldToOrthoPanel(volume, plane, worldMm, curSlices = null) {
  const [fi, fj, fk] = worldToVoxel(volume.invAffine, worldMm[0], worldMm[1], worldMm[2]);
  return projectVoxelToOrthoPanel(plane, fi, fj, fk, volume.dims, volume.spacing, curSlices);
}

/**
 * Convert an orthogonal slice panel's (col, row) back to continuous voxel [fi, fj, fk].
 */
export function orthoPanelToVoxel(plane, col, row, dims, sliceIndex) {
  const [nx, ny, nz] = dims;
  if (plane === 'axial') {
    return [clamp(col, 0, nx - 1), clamp(ny - 1 - row, 0, ny - 1), clamp(sliceIndex, 0, nz - 1)];
  }
  if (plane === 'sagittal') {
    return [clamp(sliceIndex, 0, nx - 1), clamp(col, 0, ny - 1), clamp(nz - 1 - row, 0, nz - 1)];
  }
  return [clamp(col, 0, nx - 1), clamp(sliceIndex, 0, ny - 1), clamp(nz - 1 - row, 0, nz - 1)];
}

/**
 * Compute letterboxed destination rect for a slice inside a canvas viewport,
 * honoring physical aspect ratio (spacingX / spacingY) and zoom/pan.
 */
export function computeSliceTransform(canvasW, canvasH, sliceW, sliceH, {
  spacingX = 1,
  spacingY = 1,
  zoom = 1,
  panX = 0,
  panY = 0,
  pad = 12,
} = {}) {
  const physW = Math.max(1e-6, sliceW * spacingX);
  const physH = Math.max(1e-6, sliceH * spacingY);
  const availW = Math.max(16, canvasW - pad * 2);
  const availH = Math.max(16, canvasH - pad * 2);
  const baseScale = Math.min(availW / physW, availH / physH) * Math.max(0.25, zoom);
  const drawW = physW * baseScale;
  const drawH = physH * baseScale;
  const ox = (canvasW - drawW) * 0.5 + panX;
  const oy = (canvasH - drawH) * 0.5 + panY;
  return {
    ox,
    oy,
    drawW,
    drawH,
    scaleX: drawW / sliceW,
    scaleY: drawH / sliceH,
    toCanvas(col, row) {
      return [ox + (col + 0.5) * (drawW / sliceW), oy + (row + 0.5) * (drawH / sliceH)];
    },
    toSlice(cx, cy) {
      return [(cx - ox) / (drawW / sliceW) - 0.5, (cy - oy) / (drawH / sliceH) - 0.5];
    },
  };
}

/**
 * Resolve theme-aware canvas palette tokens from CSS custom properties (never hardcoded dark-only).
 */
export function resolveThemeCanvasColors(el = null) {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') {
    return {
      bg: '#11161d',
      surface: '#11161d',
      fg: '#e5e7eb',
      muted: '#9ca3af',
      border: '#334155',
      accent: '#22c55e',
      warn: '#f59e0b',
      danger: '#ef4444',
      info: '#38bdf8',
    };
  }
  const docEl = document.documentElement;
  const target = el || docEl;
  const cs = getComputedStyle(target);
  const rootCs = target === docEl ? cs : getComputedStyle(docEl);
  const read = (name, fallback) => cs.getPropertyValue(name).trim() || rootCs.getPropertyValue(name).trim() || fallback;
  const isLight = docEl.dataset.theme === 'light' || docEl.dataset.neurodeskTheme === 'light';
  const bgFallback = isLight ? '#f3f4f6' : '#0f141b';
  const bg = read('--nd-color-viewer-bg', read('--nd-color-bg', bgFallback));
  return {
    bg,
    surface: read('--nd-color-surface', bg),
    fg: read('--nd-color-text', isLight ? '#111827' : '#f3f4f6'),
    muted: read('--nd-color-text-muted', isLight ? '#4b5563' : '#9ca3af'),
    border: read('--nd-color-border', isLight ? '#d1d5db' : '#334155'),
    accent: read('--nd-color-primary', '#16a34a'),
    warn: read('--nd-color-warning', '#d97706'),
    danger: read('--nd-color-error', '#dc2626'),
    info: read('--nd-color-accent', '#0284c7'),
  };
}

/**
 * Synchronize HTMLCanvasElement backing buffer size to CSS layout × clamped DPR.
 */
export function syncCanvasDpr(canvas, {
  minWidth = 1,
  minHeight = 1,
  fallbackWidth = 600,
  fallbackHeight = 360,
  maxDpr = 2,
} = {}) {
  const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : { width: 0, height: 0 };
  const dpr = Math.min(maxDpr, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const cssW = Math.max(minWidth, Math.floor(rect.width || fallbackWidth));
  const cssH = Math.max(minHeight, Math.floor(rect.height || fallbackHeight));
  const targetW = Math.max(1, Math.round(cssW * dpr));
  const targetH = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  return { w: cssW, h: cssH, dpr };
}

/**
 * Observe canvas resizes and document theme attribute changes, returning a cleanup function.
 */
export function observeCanvasLifecycle(canvas, onRender) {
  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => onRender())
    : null;
  if (resizeObserver && canvas) {
    resizeObserver.observe(canvas);
  }
  const themeObserver = typeof MutationObserver === 'function' && typeof document !== 'undefined'
    ? new MutationObserver(() => onRender())
    : null;
  if (themeObserver && document.documentElement) {
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-neurodesk-theme', 'data-theme', 'class'],
    });
  }
  return () => {
    resizeObserver?.disconnect();
    themeObserver?.disconnect();
  };
}

/**
 * Compute standard multi-panel layout rectangles for CBCT MPR canvases.
 */
export function layoutMprPanels(width, height, mode = 'three-up') {
  if (mode === 'single') {
    return { main: { x: 0, y: 0, w: width, h: height } };
  }
  if (mode === 'two-col') {
    if (width >= 520) {
      const leftW = Math.floor(width * 0.5);
      return {
        left: { x: 0, y: 0, w: leftW, h: height },
        right: { x: leftW, y: 0, w: width - leftW, h: height },
      };
    }
    const topH = Math.floor(height * 0.5);
    return {
      left: { x: 0, y: 0, w: width, h: topH },
      right: { x: 0, y: topH, w: width, h: height - topH },
    };
  }
  if (mode === 'quad') {
    const halfW = Math.floor(width * 0.5);
    const halfH = Math.floor(height * 0.5);
    return {
      topLeft: { x: 0, y: 0, w: halfW, h: halfH },
      topRight: { x: halfW, y: 0, w: width - halfW, h: halfH },
      bottomLeft: { x: 0, y: halfH, w: halfW, h: height - halfH },
      bottomRight: { x: halfW, y: halfH, w: width - halfW, h: height - halfH },
    };
  }
  if (mode === 'two-top-one-bottom') {
    if (width >= 520) {
      const halfW = Math.floor(width * 0.5);
      const topH = Math.floor(height * 0.56);
      return {
        topLeft: { x: 0, y: 0, w: halfW, h: topH },
        topRight: { x: halfW, y: 0, w: width - halfW, h: topH },
        bottom: { x: 0, y: topH, w: width, h: height - topH },
      };
    }
    const rowH = Math.floor(height / 3);
    return {
      topLeft: { x: 0, y: 0, w: width, h: rowH },
      topRight: { x: 0, y: rowH, w: width, h: rowH },
      bottom: { x: 0, y: rowH * 2, w: width, h: height - rowH * 2 },
    };
  }
  // Default: 'three-up' (3 side-by-side columns on wide screens, 1 top + 2 bottom on narrow screens)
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

/**
 * Draw a 2D slice onto a CanvasRenderingContext2D within a target panel rectangle.
 * Returns the transform for overlaying annotations cleanly.
 */
export function drawSliceInPanel(ctx, slice, panelRect, {
  windowWidth = 2200,
  windowCenter = 400,
  maskData = null,
  maskColor = [45, 212, 191, 115],
  secondaryMaskData = null,
  secondaryMaskColor = [245, 158, 11, 175],
  labelData = null,
  labelPalette = null,
  invert = false,
  zoom = 1,
  panX = 0,
  panY = 0,
  pad = null,
  imageSmoothing = true,
  title = '',
  colors = null,
} = {}) {
  const palette = colors || resolveThemeCanvasColors(ctx.canvas);
  const { x, y, w, h } = panelRect;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  ctx.fillStyle = palette.bg;
  ctx.fillRect(x, y, w, h);

  const transform = computeSliceTransform(w, h, slice.width, slice.height, {
    spacingX: slice.spacingX ?? slice.stepMm ?? 1,
    spacingY: slice.spacingY ?? slice.stepMm ?? 1,
    zoom,
    panX,
    panY,
    pad: pad ?? (title ? 24 : 10),
  });

  const rgba = sliceToRgba(slice.data, slice.width, slice.height, {
    windowWidth,
    windowCenter,
    maskData,
    maskColor,
    secondaryMaskData,
    secondaryMaskColor,
    labelData,
    labelPalette,
    invert,
  });

  if (typeof OffscreenCanvas !== 'undefined' || typeof document !== 'undefined') {
    const tmp = typeof document !== 'undefined'
      ? document.createElement('canvas')
      : new OffscreenCanvas(slice.width, slice.height);
    tmp.width = slice.width;
    tmp.height = slice.height;
    const tctx = tmp.getContext('2d');
    const imgData = tctx.createImageData(slice.width, slice.height);
    imgData.data.set(rgba);
    tctx.putImageData(imgData, 0, 0);
    ctx.imageSmoothingEnabled = imageSmoothing;
    ctx.drawImage(tmp, x + transform.ox, y + transform.oy, transform.drawW, transform.drawH);
  }

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

  if (title) {
    ctx.fillStyle = palette.fg;
    ctx.font = '600 12px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, x + 10, y + 16);
  }
  ctx.restore();

  return {
    ...transform,
    toCanvas(col, row) {
      return [x + transform.ox + (col + 0.5) * transform.scaleX, y + transform.oy + (row + 0.5) * transform.scaleY];
    },
    toSlice(cx, cy) {
      return [(cx - x - transform.ox) / transform.scaleX - 0.5, (cy - y - transform.oy) / transform.scaleY - 0.5];
    },
  };
}

/**
 * Shared MPR canvas drawing helpers: crosshairs, point markers, polylines,
 * orientation labels, label pills/badges, physical scale bars, and empty panels.
 */
export function drawMprCrosshair(ctx, rect, cx, cy, color, {
  alpha = 0.45,
  dash = [4, 4],
  boundsRect = null,
} = {}) {
  const b = boundsRect || rect;
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();
  ctx.strokeStyle = color;
  ctx.globalAlpha = alpha;
  ctx.lineWidth = 1;
  if (dash) ctx.setLineDash(dash);
  ctx.beginPath();
  ctx.moveTo(b.x, cy);
  ctx.lineTo(b.x + b.w, cy);
  ctx.moveTo(cx, b.y);
  ctx.lineTo(cx, b.y + b.h);
  ctx.stroke();
  ctx.restore();
}

export function drawMprMarker(ctx, x, y, label, color, palette, {
  active = false,
  faded = false,
  hollow = false,
  radius = null,
} = {}) {
  const r = radius ?? (active ? 5.5 : 4);
  ctx.save();
  ctx.globalAlpha = faded ? 0.45 : 1;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  if (hollow) {
    ctx.lineWidth = active ? 2 : 1.5;
    ctx.strokeStyle = color;
    ctx.stroke();
  } else {
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = active ? 2 : 1.25;
    ctx.strokeStyle = palette?.bg || '#0f141b';
    ctx.stroke();
  }
  if (label) {
    ctx.font = active
      ? '600 11px Inter, system-ui, sans-serif'
      : '500 10px Inter, system-ui, sans-serif';
    ctx.fillStyle = palette?.fg || color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(label, x + 7, y - 5);
  }
  ctx.restore();
}

export function drawMprPolyline(ctx, pts, color, { lineWidth = 2, alpha = 1, dash = null } = {}) {
  if (!pts || pts.length < 2) return;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.globalAlpha = alpha;
  if (dash) ctx.setLineDash(dash);
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  ctx.stroke();
  ctx.restore();
}

export function drawMprOrientationLabels(ctx, rect, labels, palette, {
  topOffset = 30,
  bottomOffset = 10,
  sideOffset = 10,
} = {}) {
  if (!labels) return;
  ctx.save();
  ctx.fillStyle = palette.muted;
  ctx.font = '600 11px Inter, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  if (labels.top) {
    ctx.textAlign = 'center';
    ctx.fillText(labels.top, rect.x + rect.w * 0.5, rect.y + topOffset);
  }
  if (labels.bottom) {
    ctx.textAlign = 'center';
    ctx.fillText(labels.bottom, rect.x + rect.w * 0.5, rect.y + rect.h - bottomOffset);
  }
  if (labels.left) {
    ctx.textAlign = 'left';
    ctx.fillText(labels.left, rect.x + sideOffset, rect.y + rect.h * 0.5);
  }
  if (labels.right) {
    ctx.textAlign = 'right';
    ctx.fillText(labels.right, rect.x + rect.w - sideOffset, rect.y + rect.h * 0.5);
  }
  ctx.restore();
}

export function drawMprBadge(ctx, text, x, y, palette, {
  align = 'center',
  borderColor = null,
  bgColor = null,
  bgAlpha = 0.86,
  fgColor = null,
  font = '600 11px Inter, system-ui, sans-serif',
  padX = 6,
  boxH = 18,
} = {}) {
  ctx.save();
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(text).width) + padX * 2;
  let rx = x;
  if (align === 'center') rx = x - w * 0.5;
  else if (align === 'right') rx = x - w;
  const ry = y - boxH * 0.5;

  ctx.fillStyle = bgColor || palette.bg;
  ctx.globalAlpha = bgAlpha;
  ctx.fillRect(rx, ry, w, boxH);
  ctx.globalAlpha = 1;
  if (borderColor || palette.border) {
    ctx.strokeStyle = borderColor || palette.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(rx + 0.5, ry + 0.5, w - 1, boxH - 1);
  }
  ctx.fillStyle = fgColor || palette.fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, rx + w * 0.5, y + 0.5);
  ctx.restore();
}

export function drawMprScaleBar(ctx, panelRect, pxPerMm, palette, {
  barMm = 10,
  label = null,
} = {}) {
  if (!Number.isFinite(pxPerMm) || pxPerMm <= 0) return;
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
  ctx.font = '600 10px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(label || `${barMm} mm`, (x0 + x1) * 0.5, y - 6);
  ctx.restore();
}

export function drawMprPlaceholderPanel(ctx, rect, title, subtitle, palette) {
  ctx.save();
  ctx.fillStyle = palette.bg;
  ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1);
  if (title) {
    ctx.fillStyle = palette.fg;
    ctx.font = '600 12px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, rect.x + 10, rect.y + 16);
  }
  if (subtitle) {
    ctx.fillStyle = palette.muted;
    ctx.font = '400 12px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(subtitle, rect.x + rect.w * 0.5, rect.y + rect.h * 0.5);
  }
  ctx.restore();
}

/**
 * Export an HTMLCanvasElement's current rendering (drawn from a frozen snapshot!) to PNG bytes.
 */
export function canvasToPngBytes(canvas) {
  const ctx = canvas.getContext('2d');
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return encodeRgbaToPng(img.data, canvas.width, canvas.height);
}

/**
 * Render an offscreen multi-panel snapshot strictly from a frozen run snapshot and encode PNG bytes.
 */
export function renderMprSnapshotPng(width, height, drawFn, { canvasEl = null } = {}) {
  const offscreen = typeof document !== 'undefined'
    ? Object.assign(document.createElement('canvas'), { width, height })
    : new OffscreenCanvas(width, height);
  const ctx = offscreen.getContext('2d');
  const palette = resolveThemeCanvasColors(canvasEl || (typeof document !== 'undefined' ? document.documentElement : null));
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);
  drawFn(ctx, { width, height, palette });
  return canvasToPngBytes(offscreen);
}

/**
 * Interactive multi-panel Canvas 2D CBCT MPR viewer with synchronized slices,
 * wheel slice-scroll/zoom, touch pinch-to-zoom, pan, crosshairs, window/level,
 * custom panel/overlay/handle hooks, resize/theme observers, and clean teardown.
 */
export function createMprCanvasViewer(canvas, {
  layout = 'three-up',
  planes = ORTHO_PLANES,
  anatomical = false,
  getPanels = null,
  getPanelOverlay = null,
  getPanelTitle = null,
  getMaskData = null,
  maskColor = [34, 197, 94, 130],
  getSecondaryMaskData = null,
  secondaryMaskColor = [245, 158, 11, 175],
  getLabelVolume = null,
  labelPalette = null,
  windowWidth: initialWw = 2200,
  windowCenter: initialWc = 400,
  invert: initialInvert = false,
  zoomRange = [0.5, 6],
  perPanelPan = false,
  wheelMode = 'slice', // 'slice' | 'zoom'
  panButtons = 'shift-or-aux', // 'shift-or-aux' | 'alt-or-aux' | 'primary-drag'
  tapThresholdPx = 6,
  showCrosshairs = true,
  crosshairColor = null,
  showOrientationLabels = false,
  enablePinchZoom = true,
  enableKeyboard = true,
  minWidth = 300,
  minHeight = 220,
  imageSmoothing = true,
  syncSlicesOnPick = true,
  isBusy = () => false,
  onSliceChange = null,
  onPick = null,
  onHover = null,
  onZoomChange = null,
  onPointerDown = null,
  onPointerMove = null,
  onPointerUp = null,
  onKeyDown = null,
  renderEmpty = null,
  renderFooter = null,
} = {}) {
  let volume = null;
  let slices = { axial: 0, sagittal: 0, coronal: 0 };
  let windowWidth = initialWw;
  let windowCenter = initialWc;
  let invert = Boolean(initialInvert);
  let zoom = 1;
  let sharedPan = [0, 0];
  let panelPans = {};
  let viewMode = 'default';
  let locked = false;
  let sliceCache = new Map();
  let lastLayout = [];

  const activePointers = new Map();
  let panDrag = null;
  let customDrag = null;
  let pendingTap = null;
  let pinchState = null;

  const [minZoom, maxZoom] = zoomRange;

  function maxIndexFor(plane) {
    if (!volume) return 0;
    if (plane === 'axial') return Math.max(0, volume.dims[2] - 1);
    if (plane === 'sagittal') return Math.max(0, volume.dims[0] - 1);
    return Math.max(0, volume.dims[1] - 1);
  }

  function getPanFor(panelId) {
    if (!perPanelPan) return sharedPan;
    if (!panelPans[panelId]) panelPans[panelId] = [0, 0];
    return panelPans[panelId];
  }

  function setPanFor(panelId, x, y) {
    if (perPanelPan) panelPans[panelId] = [x, y];
    else sharedPan = [x, y];
  }

  function resetPan() {
    sharedPan = [0, 0];
    panelPans = {};
  }

  function getCachedOrthoSlice(plane, idx) {
    const key = `${anatomical ? 'anat' : 'ortho'}:${plane}:${idx}`;
    if (sliceCache.has(key)) return sliceCache.get(key);
    const slice = anatomical
      ? extractAnatomicalSlice(volume, plane, idx)
      : extractOrthoSlice(volume, plane, idx);
    if (sliceCache.size > 12) sliceCache.clear();
    sliceCache.set(key, slice);
    return slice;
  }

  function defaultPanelTitle(plane, slice) {
    if (getPanelTitle) return getPanelTitle(plane, slice, { volume, slices });
    const axis = plane === 'axial' ? 'Z' : plane === 'sagittal' ? 'X' : 'Y';
    const label = plane[0].toUpperCase() + plane.slice(1);
    return `${label} ${axis} ${slice.index + 1}/${slice.depth}`;
  }

  function buildDefaultPanels(w, h) {
    const rects = typeof layout === 'function'
      ? layout(w, h, { viewMode, volume, slices })
      : layoutMprPanels(w, h, layout);
    const out = [];
    for (const plane of planes) {
      const rect = rects[plane] || rects.main;
      if (!rect) continue;
      out.push({
        id: plane,
        plane,
        rect,
        sliceIndex: slices[plane],
      });
    }
    return out;
  }

  function render() {
    const { w, h, dpr } = syncCanvasDpr(canvas, { minWidth, minHeight });
    const ctx = canvas.getContext('2d');
    const palette = resolveThemeCanvasColors(canvas);

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);

    if (!volume && !getPanels) {
      lastLayout = [];
      renderEmpty?.(ctx, { w, h, palette });
      ctx.restore();
      return;
    }

    const panelSpecs = getPanels
      ? getPanels({ volume, slices, viewMode, windowWidth, windowCenter, invert, zoom, pan: sharedPan, w, h, palette })
      : buildDefaultPanels(w, h);

    if (!panelSpecs || panelSpecs.length === 0) {
      lastLayout = [];
      renderEmpty?.(ctx, { w, h, palette });
      ctx.restore();
      return;
    }

    const nextLayout = [];
    for (const spec of panelSpecs) {
      if (!spec || !spec.rect) continue;
      const { id = spec.plane || 'panel', rect } = spec;

      if (spec.placeholder) {
        drawMprPlaceholderPanel(ctx, rect, spec.placeholder.title, spec.placeholder.subtitle, palette);
        nextLayout.push({ id, plane: spec.plane || null, rect, transform: null, slice: null, spec });
        continue;
      }

      if (typeof spec.drawCustom === 'function') {
        const customMeta = spec.drawCustom(ctx, { rect, palette, volume, slices, zoom, pan: getPanFor(id) });
        nextLayout.push({ id, plane: spec.plane || null, rect, transform: customMeta?.transform || null, slice: customMeta?.slice || null, customMeta, spec });
        continue;
      }

      const isOrtho = Boolean(spec.plane && ORTHO_PLANES.includes(spec.plane) && !spec.slice && volume);
      const slice = spec.slice || (isOrtho ? getCachedOrthoSlice(spec.plane, spec.sliceIndex ?? slices[spec.plane]) : null);
      if (!slice) {
        nextLayout.push({ id, plane: spec.plane || null, rect, transform: null, slice: null, spec });
        continue;
      }

      let maskSlice = spec.maskSlice ?? null;
      if (!maskSlice && isOrtho && getMaskData) {
        const maskVol = getMaskData(spec.plane, slice.index);
        if (maskVol) {
          maskSlice = maskVol.length === slice.width * slice.height
            ? maskVol
            : extractMaskOrthoSlice(maskVol, volume.dims, spec.plane, slice.index);
        }
      }
      let secMaskSlice = spec.secondaryMaskSlice ?? null;
      if (!secMaskSlice && isOrtho && getSecondaryMaskData) {
        const secVol = getSecondaryMaskData(spec.plane, slice.index);
        if (secVol) {
          secMaskSlice = secVol.length === slice.width * slice.height
            ? secVol
            : extractMaskOrthoSlice(secVol, volume.dims, spec.plane, slice.index);
        }
      }
      let labelSlice = spec.labelSlice ?? null;
      if (!labelSlice && isOrtho && getLabelVolume) {
        const lv = getLabelVolume();
        if (lv) {
          labelSlice = (anatomical ? extractAnatomicalSlice(lv, spec.plane, slice.index) : extractOrthoSlice(lv, spec.plane, slice.index)).data;
        }
      }

      const [panX, panY] = spec.pan ?? (spec.allowPan === false ? [0, 0] : getPanFor(id));
      const panelZoom = spec.zoom ?? zoom;
      const title = spec.title !== undefined ? spec.title : (isOrtho ? defaultPanelTitle(spec.plane, slice) : '');
      const transform = drawSliceInPanel(ctx, slice, rect, {
        windowWidth: spec.windowWidth ?? windowWidth,
        windowCenter: spec.windowCenter ?? windowCenter,
        maskData: maskSlice,
        maskColor: spec.maskColor ?? maskColor,
        secondaryMaskData: secMaskSlice,
        secondaryMaskColor: spec.secondaryMaskColor ?? secondaryMaskColor,
        labelData: labelSlice,
        labelPalette: spec.labelPalette ?? labelPalette,
        invert: spec.invert ?? invert,
        zoom: panelZoom,
        panX,
        panY,
        pad: spec.pad ?? null,
        imageSmoothing: spec.imageSmoothing ?? imageSmoothing,
        title,
        colors: palette,
      });

      const showCh = spec.showCrosshair ?? (isOrtho && showCrosshairs && !anatomical);
      if (showCh && volume && isOrtho) {
        const ch = projectVoxelToOrthoPanel(spec.plane, slices.sagittal, slices.coronal, slices.axial, volume.dims, volume.spacing, slices);
        const [chX, chY] = transform.toCanvas(ch.col, ch.row);
        drawMprCrosshair(ctx, rect, chX, chY, crosshairColor || palette.info);
      }

      if ((spec.showOrientationLabels ?? showOrientationLabels) && slice.labels) {
        drawMprOrientationLabels(ctx, rect, slice.labels, palette);
      }

      const panelHit = { id, plane: spec.plane || null, rect, transform, slice, spec, palette, volume, slices };
      if (typeof spec.drawOverlay === 'function') {
        spec.drawOverlay(ctx, panelHit);
      } else if (typeof getPanelOverlay === 'function') {
        getPanelOverlay(ctx, panelHit);
      }

      nextLayout.push(panelHit);
    }

    renderFooter?.(ctx, { w, h, palette, volume, slices });
    lastLayout = nextLayout;
    ctx.restore();
  }

  function eventCoords(event) {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  function hitTest(cx, cy) {
    for (const entry of lastLayout) {
      if (!pointInRect(cx, cy, entry.rect)) continue;
      let col = null;
      let row = null;
      let inBounds = false;
      let voxel = null;
      let worldMm = null;
      let intensity = null;
      if (entry.transform && entry.slice) {
        [col, row] = entry.transform.toSlice(cx, cy);
        inBounds = col >= -0.5 && row >= -0.5 && col <= entry.slice.width - 0.5 && row <= entry.slice.height - 0.5;
        if (volume && entry.plane && ORTHO_PLANES.includes(entry.plane) && !anatomical) {
          const sliceIdx = entry.spec?.sliceIndex ?? slices[entry.plane];
          voxel = orthoPanelToVoxel(entry.plane, col, row, volume.dims, sliceIdx);
          worldMm = voxelToWorld(volume.affine, voxel[0], voxel[1], voxel[2]);
          intensity = sampleVolumeTrilinear(volume, voxel[0], voxel[1], voxel[2]);
        }
      }
      return { ...entry, cx, cy, col, row, inBounds, voxel, worldMm, intensity };
    }
    return null;
  }

  function isDisabled() {
    return locked || Boolean(isBusy());
  }

  function cancelDrag() {
    if (panDrag && panDrag.pointerId !== undefined) {
      try { canvas.releasePointerCapture?.(panDrag.pointerId); } catch { /* noop */ }
    }
    if (customDrag && customDrag.pointerId !== undefined) {
      try { canvas.releasePointerCapture?.(customDrag.pointerId); } catch { /* noop */ }
    }
    panDrag = null;
    customDrag = null;
    pendingTap = null;
    pinchState = null;
    activePointers.clear();
  }

  function shouldPanOnDown(event) {
    if (panButtons === 'shift-or-aux') {
      return event.shiftKey || event.button === 1 || event.button === 2;
    }
    if (panButtons === 'alt-or-aux') {
      return event.altKey || event.button === 1;
    }
    return event.button === 1 || event.button === 2;
  }

  function handlePointerDown(event) {
    if (isDisabled()) {
      cancelDrag();
      return;
    }
    const [cx, cy] = eventCoords(event);
    activePointers.set(event.pointerId, { x: cx, y: cy });

    if (enablePinchZoom && activePointers.size >= 2) {
      pendingTap = null;
      panDrag = null;
      customDrag = null;
      if (activePointers.size === 2) {
        const [a, b] = [...activePointers.values()];
        pinchState = { dist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), startZoom: zoom };
      }
      return;
    }

    const hit = hitTest(cx, cy);
    if (!hit) return;

    if (shouldPanOnDown(event)) {
      event.preventDefault();
      canvas.setPointerCapture?.(event.pointerId);
      const [ox, oy] = getPanFor(hit.id);
      panDrag = { pointerId: event.pointerId, panelId: hit.id, startX: cx, startY: cy, origX: ox, origY: oy };
      return;
    }

    if (typeof onPointerDown === 'function') {
      const handled = onPointerDown(hit, api, event);
      if (handled) {
        customDrag = { pointerId: event.pointerId, hit };
        canvas.setPointerCapture?.(event.pointerId);
        return;
      }
    }

    if (event.button !== 0) return;

    if (panButtons === 'primary-drag') {
      canvas.focus?.({ preventScroll: true });
      const [ox, oy] = getPanFor(hit.id);
      panDrag = {
        pointerId: event.pointerId,
        panelId: hit.id,
        startX: cx,
        startY: cy,
        origX: ox,
        origY: oy,
        moved: false,
        threshold: tapThresholdPx,
      };
      pendingTap = { pointerId: event.pointerId, startX: cx, startY: cy, hit, event };
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }

    pendingTap = { pointerId: event.pointerId, startX: cx, startY: cy, hit, event };
  }

  function handlePointerMove(event) {
    const [cx, cy] = eventCoords(event);
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { x: cx, y: cy });
    }

    if (isDisabled()) {
      cancelDrag();
      return;
    }

    if (enablePinchZoom && activePointers.size >= 2 && pinchState) {
      const [a, b] = [...activePointers.values()];
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      if (dist > 8) {
        zoom = clamp(pinchState.startZoom * (dist / pinchState.dist), minZoom, maxZoom);
        onZoomChange?.(zoom);
        render();
      }
      return;
    }

    if (customDrag && customDrag.pointerId === event.pointerId) {
      onPointerMove?.(cx, cy, event, api);
      return;
    }

    if (panDrag && panDrag.pointerId === event.pointerId) {
      const dx = cx - panDrag.startX;
      const dy = cy - panDrag.startY;
      const threshold = panDrag.threshold || 0;
      if (!threshold || panDrag.moved || Math.hypot(dx, dy) >= threshold) {
        panDrag.moved = true;
        pendingTap = null;
        setPanFor(panDrag.panelId, panDrag.origX + dx, panDrag.origY + dy);
        render();
      }
      return;
    }

    if (pendingTap && pendingTap.pointerId === event.pointerId) {
      if (Math.hypot(cx - pendingTap.startX, cy - pendingTap.startY) >= tapThresholdPx) {
        pendingTap = null;
      }
    }

    if (onHover) {
      const hit = hitTest(cx, cy);
      if (hit) onHover(hit);
    }
  }

  function commitTap(tap, event) {
    const hit = tap.hit;
    if (volume && hit.plane && ORTHO_PLANES.includes(hit.plane) && hit.voxel && syncSlicesOnPick) {
      slices = {
        sagittal: clamp(Math.round(hit.voxel[0]), 0, volume.dims[0] - 1),
        coronal: clamp(Math.round(hit.voxel[1]), 0, volume.dims[1] - 1),
        axial: clamp(Math.round(hit.voxel[2]), 0, volume.dims[2] - 1),
      };
      onSliceChange?.({ ...slices });
    }
    onPick?.({ ...hit, event });
    render();
  }

  function handlePointerUp(event) {
    const [cx, cy] = eventCoords(event);
    const tap = pendingTap && pendingTap.pointerId === event.pointerId ? pendingTap : null;
    const wasPinch = Boolean(pinchState);

    if (customDrag && customDrag.pointerId === event.pointerId) {
      try { canvas.releasePointerCapture?.(event.pointerId); } catch { /* noop */ }
      customDrag = null;
      onPointerUp?.(cx, cy, event, api);
    }

    if (panDrag && panDrag.pointerId === event.pointerId) {
      try { canvas.releasePointerCapture?.(event.pointerId); } catch { /* noop */ }
      const moved = Boolean(panDrag.moved);
      panDrag = null;
      if (moved) {
        pendingTap = null;
      }
    }

    if (pendingTap?.pointerId === event.pointerId) {
      pendingTap = null;
    }

    activePointers.delete(event.pointerId);
    if (activePointers.size < 2) pinchState = null;

    if (
      tap
      && !wasPinch
      && !isDisabled()
      && Math.hypot(cx - tap.startX, cy - tap.startY) < tapThresholdPx
    ) {
      commitTap(tap, event);
    }
  }

  function handlePointerCancel(event) {
    if (customDrag?.pointerId === event.pointerId) {
      customDrag = null;
      onPointerUp?.(0, 0, event, api);
    }
    if (panDrag?.pointerId === event.pointerId) panDrag = null;
    if (pendingTap?.pointerId === event.pointerId) pendingTap = null;
    activePointers.delete(event.pointerId);
    if (activePointers.size < 2) pinchState = null;
  }

  function handleWheel(event) {
    if (isDisabled() || (!volume && !lastLayout.length)) return;
    const [cx, cy] = eventCoords(event);
    const hit = hitTest(cx, cy);
    if (!hit) return;
    event.preventDefault();

    const shouldZoom = wheelMode === 'zoom' || event.ctrlKey || event.metaKey || !hit.plane || !ORTHO_PLANES.includes(hit.plane) || !volume;
    if (shouldZoom) {
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoom = clamp(zoom * factor, minZoom, maxZoom);
      onZoomChange?.(zoom);
      render();
      return;
    }

    const delta = event.deltaY > 0 ? 1 : -1;
    slices[hit.plane] = clamp(slices[hit.plane] + delta, 0, maxIndexFor(hit.plane));
    onSliceChange?.({ ...slices });
    render();
  }

  function handleKeyDown(event) {
    if (!enableKeyboard || isDisabled()) return;
    if (typeof onKeyDown === 'function' && onKeyDown(event, api)) {
      return;
    }
    if (!volume) return;
    if (event.key === '0') {
      event.preventDefault();
      zoom = 1;
      resetPan();
      onZoomChange?.(zoom);
      render();
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoom = clamp(zoom * 1.2, minZoom, maxZoom);
      onZoomChange?.(zoom);
      render();
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      zoom = clamp(zoom / 1.2, minZoom, maxZoom);
      onZoomChange?.(zoom);
      render();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      slices.axial = clamp(slices.axial + 1, 0, maxIndexFor('axial'));
      onSliceChange?.({ ...slices });
      render();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      slices.axial = clamp(slices.axial - 1, 0, maxIndexFor('axial'));
      onSliceChange?.({ ...slices });
      render();
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      slices.sagittal = clamp(slices.sagittal + 1, 0, maxIndexFor('sagittal'));
      onSliceChange?.({ ...slices });
      render();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      slices.sagittal = clamp(slices.sagittal - 1, 0, maxIndexFor('sagittal'));
      onSliceChange?.({ ...slices });
      render();
    }
  }

  function handleContextMenu(event) {
    if (volume || lastLayout.length) event.preventDefault();
  }

  canvas.addEventListener('pointerdown', handlePointerDown);
  canvas.addEventListener('pointermove', handlePointerMove);
  canvas.addEventListener('pointerup', handlePointerUp);
  canvas.addEventListener('pointercancel', handlePointerCancel);
  canvas.addEventListener('wheel', handleWheel, { passive: false });
  canvas.addEventListener('keydown', handleKeyDown);
  canvas.addEventListener('contextmenu', handleContextMenu);

  const stopObserving = observeCanvasLifecycle(canvas, render);

  const api = {
    setVolume(nextVol, { focusWorldMm: focusPt = null, slices: initialSlices = null, notify = true } = {}) {
      volume = nextVol;
      sliceCache.clear();
      zoom = 1;
      resetPan();
      cancelDrag();
      if (volume) {
        if (initialSlices) {
          slices = {
            sagittal: clamp(Math.round(initialSlices.sagittal ?? Math.floor(volume.dims[0] / 2)), 0, volume.dims[0] - 1),
            coronal: clamp(Math.round(initialSlices.coronal ?? Math.floor(volume.dims[1] / 2)), 0, volume.dims[1] - 1),
            axial: clamp(Math.round(initialSlices.axial ?? Math.floor(volume.dims[2] / 2)), 0, volume.dims[2] - 1),
          };
        } else if (focusPt) {
          const [fi, fj, fk] = worldToVoxel(volume.invAffine, focusPt[0], focusPt[1], focusPt[2]);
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
        if (notify) onSliceChange?.({ ...slices });
      }
      render();
    },
    getVolume() {
      return volume;
    },
    focusWorldMm(ptMm, { notify = true } = {}) {
      if (!volume || !ptMm) return;
      const [fi, fj, fk] = worldToVoxel(volume.invAffine, ptMm[0], ptMm[1], ptMm[2]);
      slices = {
        sagittal: clamp(Math.round(fi), 0, volume.dims[0] - 1),
        coronal: clamp(Math.round(fj), 0, volume.dims[1] - 1),
        axial: clamp(Math.round(fk), 0, volume.dims[2] - 1),
      };
      if (notify) onSliceChange?.({ ...slices });
      render();
    },
    setSlice(plane, index, { notify = false } = {}) {
      if (!volume || !ORTHO_PLANES.includes(plane)) return;
      slices[plane] = clamp(Math.round(index), 0, maxIndexFor(plane));
      if (notify) onSliceChange?.({ ...slices });
      render();
    },
    setSlices(patch, { notify = false } = {}) {
      if (!volume || !patch) return;
      for (const plane of ORTHO_PLANES) {
        if (patch[plane] !== undefined && Number.isFinite(Number(patch[plane]))) {
          slices[plane] = clamp(Math.round(Number(patch[plane])), 0, maxIndexFor(plane));
        }
      }
      if (notify) onSliceChange?.({ ...slices });
      render();
    },
    getSlices() {
      return { ...slices };
    },
    setWindowLevel({ width, center, inverted } = {}) {
      if (Number.isFinite(width) && width > 0) windowWidth = width;
      if (Number.isFinite(center)) windowCenter = center;
      if (typeof inverted === 'boolean') invert = inverted;
      render();
    },
    getWindowLevel() {
      return { width: windowWidth, center: windowCenter, inverted: invert };
    },
    setViewMode(mode) {
      viewMode = mode;
      render();
    },
    getViewMode() {
      return viewMode;
    },
    setLocked(nextLocked) {
      locked = Boolean(nextLocked);
      if (locked) cancelDrag();
    },
    zoomBy(factor) {
      zoom = clamp(zoom * factor, minZoom, maxZoom);
      onZoomChange?.(zoom);
      render();
    },
    setZoom(nextZoom) {
      if (!Number.isFinite(nextZoom)) return;
      zoom = clamp(nextZoom, minZoom, maxZoom);
      onZoomChange?.(zoom);
      render();
    },
    getZoom() {
      return zoom;
    },
    setPan(x, y, panelId = 'main') {
      setPanFor(panelId, x, y);
      render();
    },
    getPan(panelId = 'main') {
      return [...getPanFor(panelId)];
    },
    resetView() {
      zoom = 1;
      resetPan();
      onZoomChange?.(zoom);
      render();
    },
    cancelDrag,
    getLayout() {
      return lastLayout;
    },
    hitTest,
    invalidateCache() {
      sliceCache.clear();
    },
    render,
    destroy() {
      cancelDrag();
      stopObserving();
      canvas.removeEventListener('pointerdown', handlePointerDown);
      canvas.removeEventListener('pointermove', handlePointerMove);
      canvas.removeEventListener('pointerup', handlePointerUp);
      canvas.removeEventListener('pointercancel', handlePointerCancel);
      canvas.removeEventListener('wheel', handleWheel);
      canvas.removeEventListener('keydown', handleKeyDown);
      canvas.removeEventListener('contextmenu', handleContextMenu);
    },
  };

  return api;
}
