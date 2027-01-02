// Shared theme-aware 2D Canvas plotting primitives for signal and kinetics explorers.

export function readPlotPalette(doc = globalThis.document) {
  const root = doc?.documentElement;
  const view = doc?.defaultView ?? globalThis;
  const styles = root && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(root) : null;
  const get = (prop, fallback) => styles?.getPropertyValue(prop)?.trim() || fallback;
  const theme = root?.getAttribute?.('data-neurodesk-theme');
  const isLight = theme === 'light';
  const isDark = !isLight;
  return {
    bg: get('--nd-color-bg', isLight ? '#ffffff' : '#0b0d10'),
    surface: get('--nd-color-surface', isLight ? '#f4f5f7' : '#151921'),
    panelBg: get('--nd-color-surface-alt', isLight ? '#f7f8fa' : '#1b1e23'),
    text: get('--nd-color-text', isLight ? '#18181b' : '#f4f4f5'),
    muted: get('--nd-color-text-muted', isLight ? '#52525b' : '#a1a1aa'),
    border: get('--nd-color-border', isLight ? '#d4d4d8' : '#27272a'),
    grid: isLight ? 'rgba(0,0,0,0.07)' : 'rgba(255,255,255,0.08)',
    accent: get('--nd-color-accent', '#16a34a'),
    good: '#16a34a',
    warn: '#d97706',
    bad: '#dc2626',
    isLight,
    isDark,
  };
}

export function setupPlotCanvas(canvas, {
  minWidth = 300,
  minHeight = 240,
  defaultWidth = 640,
  defaultHeight = 420,
  maxDpr = 2,
  resizeOnlyOnChange = false,
} = {}) {
  const view = canvas?.ownerDocument?.defaultView ?? globalThis;
  const rect = canvas.getBoundingClientRect?.() ?? { width: defaultWidth, height: defaultHeight };
  const dpr = Math.min(maxDpr, view.devicePixelRatio || 1);
  const w = Math.max(minWidth, Math.round(rect.width || defaultWidth));
  const h = Math.max(minHeight, Math.round(rect.height || defaultHeight));
  const pixelW = Math.round(w * dpr);
  const pixelH = Math.round(h * dpr);
  if (!resizeOnlyOnChange || canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h, width: w, height: h, dpr };
}

export function clipCanvasText(ctx, text, maxWidth) {
  const str = String(text ?? '');
  if (ctx.measureText(str).width <= maxWidth) return str;
  let out = str;
  while (out.length > 4 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

export function drawAxesBox(ctx, box, pal, {
  title = '',
  xLabel = '',
  yLabel = '',
  xMin = 0,
  xMax = 1,
  yMin = 0,
  yMax = 1,
  xTicks = 5,
  yTicks = 4,
  formatX = (val) => val.toFixed(1),
  formatY = (val) => (Math.abs(val) >= 1000 ? val.toExponential(1) : Math.abs(val) >= 10 ? val.toFixed(0) : val.toFixed(1)),
  fontFamily = 'Inter, system-ui, sans-serif',
  yLabelOffset = 56,
} = {}) {
  ctx.fillStyle = pal.panelBg ?? pal.surface;
  ctx.fillRect(box.x, box.y, box.w, box.h);
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(box.x, box.y, box.w, box.h);

  ctx.font = `11px ${fontFamily}`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= yTicks; i += 1) {
    const frac = i / yTicks;
    const py = box.y + box.h - frac * box.h;
    const val = yMin + frac * (yMax - yMin);
    ctx.strokeStyle = pal.grid;
    ctx.beginPath();
    ctx.moveTo(box.x, py);
    ctx.lineTo(box.x + box.w, py);
    ctx.stroke();
    ctx.fillStyle = pal.muted;
    ctx.fillText(formatY(val), box.x - 6, py);
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let i = 0; i <= xTicks; i += 1) {
    const frac = i / xTicks;
    const px = box.x + frac * box.w;
    const val = xMin + frac * (xMax - xMin);
    ctx.strokeStyle = pal.grid;
    ctx.beginPath();
    ctx.moveTo(px, box.y);
    ctx.lineTo(px, box.y + box.h);
    ctx.stroke();
    ctx.fillStyle = pal.muted;
    ctx.fillText(formatX(val), px, box.y + box.h + 5);
  }

  if (title) {
    ctx.fillStyle = pal.text;
    ctx.font = `600 12px ${fontFamily}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(clipCanvasText(ctx, title, box.w), box.x, box.y - 6);
  }

  if (xLabel) {
    ctx.fillStyle = pal.muted;
    ctx.font = `11px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(xLabel, box.x + box.w / 2, box.y + box.h + 18);
  }

  if (yLabel) {
    ctx.save();
    ctx.fillStyle = pal.muted;
    ctx.font = `11px ${fontFamily}`;
    ctx.translate(box.x - yLabelOffset, box.y + box.h / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(yLabel, 0, 0);
    ctx.restore();
  }
}

export function drawMinMaxSeries(ctx, box, trace, yMin, yMax, color, lineWidth = 1) {
  const bins = trace?.bins ?? 0;
  if (bins < 2) return;
  const span = yMax - yMin || 1;
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  for (let i = 0; i < bins; i += 1) {
    const px = box.x + (i / (bins - 1)) * box.w;
    const yLo = box.y + box.h - ((trace.min[i] - yMin) / span) * box.h;
    const yHi = box.y + box.h - ((trace.max[i] - yMin) / span) * box.h;
    ctx.moveTo(px, yLo);
    ctx.lineTo(px, Math.abs(yHi - yLo) < 0.8 ? yLo + 0.8 : yHi);
  }
  ctx.stroke();
}

export function drawLineSeries(ctx, box, arr, yMin, yMax, color, { lineWidth = 1.6, dashed = false } = {}) {
  const n = arr?.length ?? 0;
  if (n < 2) return;
  const span = yMax - yMin || 1;
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  if (dashed) ctx.setLineDash([5, 4]);
  ctx.beginPath();
  for (let i = 0; i < n; i += 1) {
    const px = box.x + (i / (n - 1)) * box.w;
    const py = box.y + box.h - ((arr[i] - yMin) / span) * box.h;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();
  if (dashed) ctx.setLineDash([]);
}

export function drawBandRibbon(ctx, xs, mean, spread, { xOf, yOf, fill }) {
  if (!xs?.length || !mean || !spread) return;
  ctx.fillStyle = fill;
  ctx.beginPath();
  for (let i = 0; i < xs.length; i += 1) {
    const x = xOf(xs[i]);
    const y = yOf(mean[i] + spread[i]);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let i = xs.length - 1; i >= 0; i -= 1) {
    ctx.lineTo(xOf(xs[i]), yOf(mean[i] - spread[i]));
  }
  ctx.closePath();
  ctx.fill();
}
