/** Shared theme-aware 2D canvas setup, hit-region indexing, hover inspection, text truncation, and PNG export. */

const FALLBACK_PALETTE = {
  bg: '#17181c',
  surface: '#23262f',
  border: '#353841',
  grid: '#353841',
  text: '#edeef3',
  textMuted: '#c1c3c8',
  textDim: '#888c96',
  primary: '#d97706',
  baseA: '#4ade80',
  baseC: '#60a5fa',
  baseG: '#fbbf24',
  baseT: '#f87171',
  sigUp: '#f87171',
  sigDown: '#60a5fa',
  sigNs: '#9ca3af',
  qualityHigh: '#4ade80',
  qualityMid: '#fbbf24',
  qualityLow: '#f87171',
  strandFwd: '#38bdf8',
  strandRev: '#c084fc',
};

function cssVar(style, name, fallback) {
  const val = style?.getPropertyValue(name)?.trim();
  return val || fallback;
}

/** Read active theme and semantic chart tokens from CSS custom properties. */
export function readThemePalette(doc = globalThis.document) {
  const root = doc?.documentElement;
  const view = doc?.defaultView;
  const style = root && view?.getComputedStyle ? view.getComputedStyle(root) : null;
  const border = cssVar(style, '--nd-color-border', FALLBACK_PALETTE.border);
  return {
    bg: cssVar(style, '--nd-color-bg', FALLBACK_PALETTE.bg),
    surface: cssVar(style, '--nd-color-surface', FALLBACK_PALETTE.surface),
    border,
    grid: cssVar(style, '--nd-color-grid', border),
    text: cssVar(style, '--nd-color-text', FALLBACK_PALETTE.text),
    textMuted: cssVar(style, '--nd-color-text-muted', FALLBACK_PALETTE.textMuted),
    textDim: cssVar(style, '--nd-color-text-dim', FALLBACK_PALETTE.textDim),
    primary: cssVar(style, '--nd-color-primary', FALLBACK_PALETTE.primary),
    baseA: cssVar(style, '--nd-color-base-a', FALLBACK_PALETTE.baseA),
    baseC: cssVar(style, '--nd-color-base-c', FALLBACK_PALETTE.baseC),
    baseG: cssVar(style, '--nd-color-base-g', FALLBACK_PALETTE.baseG),
    baseT: cssVar(style, '--nd-color-base-t', FALLBACK_PALETTE.baseT),
    sigUp: cssVar(style, '--nd-color-sig-up', FALLBACK_PALETTE.sigUp),
    sigDown: cssVar(style, '--nd-color-sig-down', FALLBACK_PALETTE.sigDown),
    sigNs: cssVar(style, '--nd-color-sig-ns', FALLBACK_PALETTE.sigNs),
    qualityHigh: cssVar(style, '--nd-color-quality-high', FALLBACK_PALETTE.qualityHigh),
    qualityMid: cssVar(style, '--nd-color-quality-mid', FALLBACK_PALETTE.qualityMid),
    qualityLow: cssVar(style, '--nd-color-quality-low', FALLBACK_PALETTE.qualityLow),
    strandFwd: cssVar(style, '--nd-color-strand-fwd', FALLBACK_PALETTE.strandFwd),
    strandRev: cssVar(style, '--nd-color-strand-rev', FALLBACK_PALETTE.strandRev),
  };
}

/** Invoke callback whenever the hosted theme switches between dark and light or brand changes. */
export function watchThemeChange(callback, doc = globalThis.document) {
  const view = doc?.defaultView;
  if (!view || !doc?.documentElement) return () => {};
  const handler = () => callback(readThemePalette(doc));
  view.addEventListener('neurodesk-theme-change', handler);
  const observer = typeof MutationObserver === 'function'
    ? new MutationObserver(handler)
    : null;
  observer?.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-neurodesk-theme', 'data-neurodesk-brand'] });
  return () => {
    view.removeEventListener('neurodesk-theme-change', handler);
    observer?.disconnect();
  };
}

const CANVAS_HIT_REGIONS = new WeakMap();
const CANVAS_HOVER_LISTENERS = new WeakMap();
const HIT_GRID_CELL = 12;

function buildPointIndex(regions) {
  const buckets = new Map();
  const nonPoints = [];
  let maxPointRadius = 0;
  for (let i = 0; i < regions.length; i += 1) {
    const reg = regions[i];
    if (!reg) continue;
    if (reg.kind === 'point') {
      const r = reg.r || 2.5;
      if (r > maxPointRadius) maxPointRadius = r;
      const cx = Math.floor(reg.x / HIT_GRID_CELL);
      const cy = Math.floor(reg.y / HIT_GRID_CELL);
      const key = `${cx},${cy}`;
      let list = buckets.get(key);
      if (!list) {
        list = [];
        buckets.set(key, list);
      }
      list.push(reg);
    } else {
      nonPoints.push(reg);
    }
  }
  return { buckets, nonPoints, maxPointRadius };
}

/**
 * Store interactive hit regions for a rendered canvas in logical CSS coordinates.
 * Supported shapes:
 * - `{ kind: 'point', x, y, r?, label, priority? }` (auto-indexed in O(1) spatial grid)
 * - `{ kind: 'arc', cx, cy, r, startAngle, endAngle, halfWidth?, priority?, label }` (continuous circular arc)
 * - `{ kind: 'segment', x1, y1, x2, y2, label }`
 * - `{ kind: 'ribbon', tx1, tx2, qx1, qx2, yTop, yBot, label }` (exact vertical cubic Bézier)
 * - `{ kind: 'rect', x, y, w, h, label }`
 * - `{ kind: 'grid', x, y, w, h, rows, cols, getLabel(row, col) }`
 */
export function setCanvasHitRegions(canvas, regions, { width, height } = {}) {
  if (!canvas || typeof canvas !== 'object') return;
  const prev = CANVAS_HIT_REGIONS.get(canvas);
  const list = Array.isArray(regions) ? regions : [];
  const { buckets, nonPoints, maxPointRadius } = buildPointIndex(list);
  CANVAS_HIT_REGIONS.set(canvas, {
    regions: list,
    buckets,
    nonPoints,
    maxPointRadius,
    width: width ?? prev?.width ?? 0,
    height: height ?? prev?.height ?? 0,
  });
  const listeners = CANVAS_HOVER_LISTENERS.get(canvas);
  if (listeners) {
    for (const refresh of listeners) refresh();
  }
}

/** Retrieve the stored hit-region metadata for a canvas, or null. */
export function getCanvasHitRegions(canvas) {
  return (canvas && typeof canvas === 'object' ? CANVAS_HIT_REGIONS.get(canvas) : null) ?? null;
}

function pointToSegmentDistSq(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) return (px - x1) * (px - x1) + (py - y1) * (py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

/**
 * Evaluate exact horizontal span `[xLeft, xRight]` at vertical coordinate `py` for a
 * ribbon bounded by two vertical cubic Béziers from `(tx, yTop)` to `(qx, yBot)`
 * with control points at `midY = (yTop + yBot) / 2`.
 */
function ribbonSpanAtY(reg, py) {
  const { tx1, tx2, qx1, qx2, yTop, yBot } = reg;
  if (py < yTop || py > yBot || yBot <= yTop) return null;
  const target = (py - yTop) / (yBot - yTop);
  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < 12; iter += 1) {
    const t = 0.5 * (lo + hi);
    const mt = 1 - t;
    const yt = 1.5 * t * mt * mt + 1.5 * t * t * mt + t * t * t;
    if (yt < target) lo = t;
    else hi = t;
  }
  const t = 0.5 * (lo + hi);
  const mt = 1 - t;
  const wQ = 3 * mt * t * t + t * t * t;
  const wT = 1 - wQ;
  const xA = tx1 * wT + qx1 * wQ;
  const xB = tx2 * wT + qx2 * wQ;
  return xA <= xB ? [xA, xB] : [xB, xA];
}

/**
 * Find the best matching hit region at logical CSS coordinates `(cssX, cssY)` on `canvas`.
 * Precedence:
 * 1. Direct point hit (`dist <= max(r + 2.5, 5)` px) — nearest, breaking ties by priority.
 * 2. Continuous `arc` hit.
 * 3. Enclosing `rect`, `grid`, or exact Bézier `ribbon` containing `(cssX, cssY)` — smallest span/area.
 * 4. Nearby `segment` (within `maxDistance`) or nearby `point` (within `max(r + 3.5, 6.5)` px).
 */
export function findCanvasHit(canvas, cssX, cssY, { maxDistance = 8 } = {}) {
  const entry = getCanvasHitRegions(canvas);
  if (!entry || !entry.regions.length || !Number.isFinite(cssX) || !Number.isFinite(cssY)) return null;

  let bestDirectPoint = null;
  let bestDirectDistSq = Infinity;
  let bestDirectPriority = -Infinity;

  let bestNearPoint = null;
  let bestNearDistSq = Infinity;
  let bestNearPriority = -Infinity;

  if (entry.buckets.size > 0) {
    const gx = Math.floor(cssX / HIT_GRID_CELL);
    const gy = Math.floor(cssY / HIT_GRID_CELL);
    const searchReach = Math.max(maxDistance, (entry.maxPointRadius || 2.5) + 3.5);
    const cellSpan = Math.max(1, Math.ceil(searchReach / HIT_GRID_CELL));
    for (let dxCell = -cellSpan; dxCell <= cellSpan; dxCell += 1) {
      for (let dyCell = -cellSpan; dyCell <= cellSpan; dyCell += 1) {
        const list = entry.buckets.get(`${gx + dxCell},${gy + dyCell}`);
        if (!list) continue;
        for (let i = 0; i < list.length; i += 1) {
          const reg = list[i];
          const dx = cssX - reg.x;
          const dy = cssY - reg.y;
          const distSq = dx * dx + dy * dy;
          const r = reg.r || 2.5;
          const directLimit = Math.max(r + 2.5, 5);
          const nearLimit = Math.max(directLimit, Math.min(Math.max(maxDistance, 6.5), r + 3.5));
          if (distSq > nearLimit * nearLimit) continue;
          const pri = reg.priority || 0;
          if (distSq <= directLimit * directLimit) {
            if (
              !bestDirectPoint
              || distSq < bestDirectDistSq - 2
              || (Math.abs(distSq - bestDirectDistSq) <= 2 && (pri > bestDirectPriority || (pri === bestDirectPriority && distSq < bestDirectDistSq)))
            ) {
              bestDirectPoint = reg;
              bestDirectDistSq = distSq;
              bestDirectPriority = pri;
            }
          }
          if (
            !bestNearPoint
            || distSq < bestNearDistSq - 2
            || (Math.abs(distSq - bestNearDistSq) <= 2 && (pri > bestNearPriority || (pri === bestNearPriority && distSq < bestNearDistSq)))
          ) {
            bestNearPoint = reg;
            bestNearDistSq = distSq;
            bestNearPriority = pri;
          }
        }
      }
    }
  }

  let bestSeg = null;
  let bestSegDistSq = maxDistance * maxDistance;

  let bestArc = null;
  let bestArcPriority = -Infinity;
  let bestArcScore = Infinity;

  let bestAreaHit = null;
  let bestAreaScore = Infinity;

  const TWO_PI = Math.PI * 2;
  for (let i = 0; i < entry.nonPoints.length; i += 1) {
    const reg = entry.nonPoints[i];
    if (reg.kind === 'arc') {
      const dx = cssX - reg.cx;
      const dy = cssY - reg.cy;
      const distR = Math.hypot(dx, dy);
      const radialDist = Math.abs(distR - reg.r);
      const halfW = Number.isFinite(reg.halfWidth) ? reg.halfWidth : 6;
      if (radialDist > halfW + 3) continue;
      let sweep = reg.endAngle - reg.startAngle;
      if (sweep < 0) sweep = ((sweep % TWO_PI) + TWO_PI) % TWO_PI;
      let score = radialDist;
      if (sweep < TWO_PI - 1e-6) {
        const ang = Math.atan2(dy, dx);
        const delta = (((ang - reg.startAngle) % TWO_PI) + TWO_PI) % TWO_PI;
        if (delta > sweep + 1e-6) {
          const angularPad = Math.min(0.04, 2 / Math.max(12, reg.r));
          const angDist = Math.min(delta - sweep, TWO_PI - delta);
          if (angDist > angularPad) continue;
          score = Math.hypot(radialDist, angDist * reg.r);
        }
      }
      const pri = reg.priority || 0;
      if (!bestArc || pri > bestArcPriority || (pri === bestArcPriority && score < bestArcScore)) {
        bestArc = reg;
        bestArcPriority = pri;
        bestArcScore = score;
      }
    } else if (reg.kind === 'segment') {
      const distSq = pointToSegmentDistSq(cssX, cssY, reg.x1, reg.y1, reg.x2, reg.y2);
      if (distSq <= bestSegDistSq) {
        bestSeg = reg;
        bestSegDistSq = distSq;
      }
    } else if (reg.kind === 'rect') {
      if (cssX >= reg.x && cssX <= reg.x + reg.w && cssY >= reg.y && cssY <= reg.y + reg.h) {
        const area = Math.max(1, reg.w * reg.h);
        if (area <= bestAreaScore) {
          bestAreaHit = reg;
          bestAreaScore = area;
        }
      }
    } else if (reg.kind === 'ribbon') {
      const span = ribbonSpanAtY(reg, cssY);
      if (span && cssX >= span[0] - 2 && cssX <= span[1] + 2) {
        const width = Math.max(1, span[1] - span[0]);
        if (width <= bestAreaScore) {
          bestAreaHit = reg;
          bestAreaScore = width;
        }
      }
    } else if (reg.kind === 'grid') {
      if (cssX >= reg.x && cssX < reg.x + reg.w && cssY >= reg.y && cssY < reg.y + reg.h && reg.rows > 0 && reg.cols > 0) {
        const row = Math.min(reg.rows - 1, Math.max(0, Math.floor(((cssY - reg.y) / reg.h) * reg.rows)));
        const col = Math.min(reg.cols - 1, Math.max(0, Math.floor(((cssX - reg.x) / reg.w) * reg.cols)));
        const label = typeof reg.getLabel === 'function' ? reg.getLabel(row, col) : '';
        if (label) {
          const area = Math.max(1, (reg.w / reg.cols) * (reg.h / reg.rows));
          if (area <= bestAreaScore) {
            bestAreaHit = { kind: 'grid', row, col, label };
            bestAreaScore = area;
          }
        }
      }
    }
  }

  if (bestDirectPoint && (!bestArc || bestDirectPriority >= bestArcPriority)) {
    return { ...bestDirectPoint, distance: Math.sqrt(bestDirectDistSq) };
  }
  if (bestArc) return { ...bestArc, distance: bestArcScore };
  if (bestAreaHit) return { ...bestAreaHit, distance: 0 };
  if (bestSeg) return { ...bestSeg, distance: Math.sqrt(bestSegDistSq) };
  if (bestNearPoint) return { ...bestNearPoint, distance: Math.sqrt(bestNearDistSq) };
  return null;
}

/**
 * Bind pointer-hover inspection on a plot canvas, displaying hovered datum details
 * inside a target metadata element and restoring idle text on leave.
 * Refreshes live if the plot redraws while the pointer stays inside the canvas.
 * Returns a cleanup function suitable for permanent `pagehide` teardown.
 */
export function bindCanvasHoverInspector(canvas, { targetEl, getIdleText } = {}) {
  if (!canvas || !targetEl || typeof canvas.addEventListener !== 'function') return () => {};
  let hovered = false;
  let lastPointer = null;
  let destroyed = false;

  const restore = () => {
    if (!hovered) return;
    hovered = false;
    targetEl.textContent = typeof getIdleText === 'function' ? (getIdleText() || '') : '';
  };

  const evaluateAt = (clientX, clientY) => {
    if (destroyed) return;
    const entry = getCanvasHitRegions(canvas);
    if (!entry || !entry.regions.length) {
      restore();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      restore();
      return;
    }
    const scaleX = entry.width > 0 ? entry.width / rect.width : 1;
    const scaleY = entry.height > 0 ? entry.height / rect.height : 1;
    const cssX = (clientX - rect.left) * scaleX;
    const cssY = (clientY - rect.top) * scaleY;
    const hit = findCanvasHit(canvas, cssX, cssY);
    if (hit?.label) {
      hovered = true;
      targetEl.textContent = hit.label;
    } else {
      restore();
    }
  };

  const onMove = (event) => {
    lastPointer = { clientX: event.clientX, clientY: event.clientY };
    evaluateAt(event.clientX, event.clientY);
  };

  const onLeave = () => {
    lastPointer = null;
    restore();
  };

  const onRegionsUpdated = () => {
    if (!lastPointer || destroyed) return;
    queueMicrotask(() => {
      if (!destroyed && lastPointer) evaluateAt(lastPointer.clientX, lastPointer.clientY);
    });
  };

  let set = CANVAS_HOVER_LISTENERS.get(canvas);
  if (!set) {
    set = new Set();
    CANVAS_HOVER_LISTENERS.set(canvas, set);
  }
  set.add(onRegionsUpdated);

  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerleave', onLeave);
  return () => {
    destroyed = true;
    canvas.removeEventListener('pointermove', onMove);
    canvas.removeEventListener('pointerleave', onLeave);
    CANVAS_HOVER_LISTENERS.get(canvas)?.delete(onRegionsUpdated);
    lastPointer = null;
    restore();
  };
}

/** Configure HiDPI backing store and return logical CSS dimensions + 2D context. */
export function prepareCanvas(
  canvas,
  { width, height, minWidth = 240, minHeight = 180, setStyleHeight = false } = {},
) {
  const rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
  const w = Math.max(minWidth, Math.round(width || rect?.width || canvas.clientWidth || 720));
  const h = Math.max(minHeight, Math.round(height || rect?.height || canvas.clientHeight || 380));
  const view = canvas.ownerDocument?.defaultView ?? globalThis;
  const dpr = Math.min(2, view.devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  if (setStyleHeight && canvas.style) {
    canvas.style.height = `${h}px`;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  setCanvasHitRegions(canvas, [], { width: w, height: h });
  return { ctx, width: w, height: h };
}

/** Clear a canvas to the active theme background (used when resetting/clearing stale results). */
export function clearCanvas(canvas, { palette = readThemePalette(canvas?.ownerDocument) } = {}) {
  const { ctx, width, height } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);
}

export function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to export canvas PNG'));
    }, 'image/png');
  });
}

export function measureLabelWidth(ctx, text, approxCharW = 6) {
  const str = String(text ?? '');
  if (!str) return 0;
  if (typeof ctx?.measureText === 'function') {
    const measured = ctx.measureText(str);
    if (measured && Number.isFinite(measured.width) && measured.width > 0) {
      return measured.width;
    }
  }
  return str.length * approxCharW;
}

/**
 * Truncate text cleanly to fit within `maxPx`, preferring nearby word/token boundaries
 * and appending an ellipsis (`…`) when truncated.
 */
export function truncateTextToWidth(ctx, text, maxPx) {
  const str = String(text ?? '');
  if (!str || !Number.isFinite(maxPx) || maxPx <= 0) return '';
  if (measureLabelWidth(ctx, str) <= maxPx) return str;
  const ell = '…';
  const ellW = measureLabelWidth(ctx, ell);
  if (ellW > maxPx) return maxPx >= 4 ? ell : '';

  let lo = 1;
  let hi = str.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = `${str.slice(0, mid).replace(/[\s_\-/]+$/, '')}${ell}`;
    if (measureLabelWidth(ctx, candidate) <= maxPx) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best <= 0) return ell;

  let cut = best;
  const nextCh = str[cut] || '';
  const prevCh = str[cut - 1] || '';
  if (nextCh && !/[\s_\-/]/.test(nextCh) && !/[\s_\-/]/.test(prevCh)) {
    const minBreak = Math.max(2, Math.ceil(cut * 0.65));
    for (let i = cut - 1; i >= minBreak; i -= 1) {
      if (/[\s_\-/]/.test(str[i])) {
        cut = i;
        break;
      }
    }
  }
  const head = str.slice(0, cut).replace(/[\s_\-/]+$/, '');
  return head ? `${head}${ell}` : ell;
}

/** Return sorted unique evenly spaced integer tick values spanning `0..maxVal`. */
export function integerTicks(maxVal, maxTicks = 5) {
  const cap = Math.max(1, Math.round(maxVal));
  const limit = Math.max(2, Math.floor(maxTicks));
  if (cap <= limit) {
    return Array.from({ length: cap + 1 }, (_, i) => i);
  }
  const rawStep = cap / limit;
  const pow = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / pow;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  const step = Math.max(1, Math.round(nice * pow));
  const out = [];
  for (let v = 0; v <= cap; v += step) {
    out.push(v);
  }
  return out;
}
