/**
 * Theme-aware Canvas 2D slice and multi-panel renderer for 3D CBCT dental apps.
 * Supports window/level grayscale display, tinted binary mask overlays,
 * touch-safe interactive pan/zoom/hit-testing, and snapshot-based PNG export.
 */

import { encode as encodePng } from 'fast-png';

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
 * Convert a 2D Float32Array slice (optionally with a Uint8Array mask slice)
 * into an RGBA Uint8ClampedArray of length width * height * 4.
 */
export function sliceToRgba(sliceData, width, height, {
  windowWidth = 2200,
  windowCenter = 400,
  maskData = null,
  maskColor = [45, 212, 191, 120],
  invert = false,
} = {}) {
  const n = width * height;
  const rgba = new Uint8ClampedArray(n * 4);
  const alpha = maskColor[3] / 255;
  const invAlpha = 1 - alpha;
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
    const o = i * 4;
    rgba[o] = r;
    rgba[o + 1] = gr;
    rgba[o + 2] = b;
    rgba[o + 3] = 255;
  }
  return rgba;
}

/**
 * Encode an RGBA canvas or raw RGBA pixel buffer as PNG bytes using fast-png.
 */
export function encodeRgbaToPng(rgba, width, height) {
  return encodePng({
    width,
    height,
    data: rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength),
    depth: 8,
    channels: 4,
  });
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
 * Resolve canvas background color from current document theme (no hardcoded dark-only color).
 */
export function resolveThemeCanvasColors(el = null) {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') {
    return {
      bg: '#11161d',
      fg: '#e5e7eb',
      muted: '#9ca3af',
      border: '#334155',
      accent: '#22c55e',
      warn: '#f59e0b',
      danger: '#ef4444',
      info: '#38bdf8',
    };
  }
  const target = el || document.documentElement;
  const cs = getComputedStyle(target);
  const read = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  const isLight = document.documentElement.dataset.theme === 'light';
  return {
    bg: read('--nd-color-viewer-bg', isLight ? '#f3f4f6' : '#0f141b'),
    fg: read('--nd-color-text', isLight ? '#111827' : '#f3f4f6'),
    muted: read('--nd-color-text-muted', isLight ? '#4b5563' : '#9ca3af'),
    border: read('--nd-color-border', isLight ? '#d1d5db' : '#334155'),
    accent: read('--nd-color-primary', '#16a34a'),
    warn: '#d97706',
    danger: '#dc2626',
    info: '#0284c7',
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
  invert = false,
  zoom = 1,
  panX = 0,
  panY = 0,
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
    pad: title ? 24 : 10,
  });

  const rgba = sliceToRgba(slice.data, slice.width, slice.height, {
    windowWidth,
    windowCenter,
    maskData,
    maskColor,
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
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(tmp, x + transform.ox, y + transform.oy, transform.drawW, transform.drawH);
  }

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

  if (title) {
    ctx.fillStyle = palette.fg;
    ctx.font = '600 12px Inter, system-ui, sans-serif';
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
 * Export an HTMLCanvasElement's current rendering (drawn from a frozen snapshot!) to a PNG Blob.
 */
export function canvasToPngBytes(canvas) {
  const ctx = canvas.getContext('2d');
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return encodeRgbaToPng(img.data, canvas.width, canvas.height);
}
