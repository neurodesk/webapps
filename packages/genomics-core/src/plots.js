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

/** Read active theme and genomic semantic tokens from CSS custom properties. */
export function readGenomicsPalette(doc = globalThis.document) {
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

/** Invoke callback whenever the hosted theme switches between dark and light. */
export function watchThemeChange(callback, doc = globalThis.document) {
  const view = doc?.defaultView;
  if (!view || !doc?.documentElement) return () => {};
  const handler = () => callback(readGenomicsPalette(doc));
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
  for (let i = 0; i < regions.length; i++) {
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
 * synteny ribbon bounded by two vertical cubic Béziers from `(tx, yTop)` to `(qx, yBot)`
 * with control points at `midY = (yTop + yBot) / 2`.
 */
function ribbonSpanAtY(reg, py) {
  const { tx1, tx2, qx1, qx2, yTop, yBot } = reg;
  if (py < yTop || py > yBot || yBot <= yTop) return null;
  // Normalized vertical Bézier y_norm(t) = 3t^2(1-t)*0.5 + 3t(1-t)^2*0.5 + t^3 = 0.5*(3t - 3t^2) ... actually:
  // With P0=0, P1=0.5, P2=0.5, P3=1: B(t) = 1.5*t*(1-t)^2 + 1.5*t^2*(1-t) + t^3 = 1.5*t - 1.5*t^2 + t^3 (monotone on [0,1]).
  const target = (py - yTop) / (yBot - yTop);
  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < 12; iter++) {
    const t = 0.5 * (lo + hi);
    const mt = 1 - t;
    const yt = 1.5 * t * mt * mt + 1.5 * t * t * mt + t * t * t;
    if (yt < target) lo = t;
    else hi = t;
  }
  const t = 0.5 * (lo + hi);
  const mt = 1 - t;
  // Horizontal cubic Bézier with P0=tx, P1=tx, P2=qx, P3=qx: x(t) = tx*(mt^3 + 3*mt^2*t) + qx*(3*mt*t^2 + t^3)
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
 * 2. Enclosing `rect`, `grid`, or exact Bézier `ribbon` containing `(cssX, cssY)` — smallest span/area.
 * 3. Nearby `segment` (within `maxDistance`) or nearby `point` (within `max(r + 3.5, 6.5)` px).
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

  // O(1) spatial grid lookup across neighborhood sized for the largest point radius
  if (entry.buckets.size > 0) {
    const gx = Math.floor(cssX / HIT_GRID_CELL);
    const gy = Math.floor(cssY / HIT_GRID_CELL);
    const searchReach = Math.max(maxDistance, (entry.maxPointRadius || 2.5) + 3.5);
    const cellSpan = Math.max(1, Math.ceil(searchReach / HIT_GRID_CELL));
    for (let dxCell = -cellSpan; dxCell <= cellSpan; dxCell++) {
      for (let dyCell = -cellSpan; dyCell <= cellSpan; dyCell++) {
        const list = entry.buckets.get(`${gx + dxCell},${gy + dyCell}`);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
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
  for (let i = 0; i < entry.nonPoints.length; i++) {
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
 * Bind pointer-hover inspection on a genomics plot canvas, displaying hovered datum details
 * inside the viewer footer metadata slot (`#viewerSecondary`) and restoring idle text on leave.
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
export function prepareCanvas(canvas, { width, height } = {}) {
  const rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
  const w = Math.max(240, Math.round(width || rect?.width || canvas.clientWidth || 720));
  const h = Math.max(180, Math.round(height || rect?.height || canvas.clientHeight || 380));
  const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  setCanvasHitRegions(canvas, [], { width: w, height: h });
  return { ctx, width: w, height: h };
}

/** Clear a canvas to the active theme background (used when resetting/clearing stale results). */
export function clearCanvas(canvas, { palette = readGenomicsPalette() } = {}) {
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

function measureLabelWidth(ctx, text, approxCharW = 6) {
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
    for (let i = cut - 1; i >= minBreak; i--) {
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

function selectEvenlySpaced(list, count) {
  if (count >= list.length) return list;
  if (count <= 0) return [];
  if (count === 1) return [list[Math.floor((list.length - 1) / 2)]];
  const out = [];
  for (let k = 0; k < count; k++) {
    const idx = Math.round((k * (list.length - 1)) / (count - 1));
    out.push(list[idx]);
  }
  return out;
}

/**
 * Distribute vertical label coordinates using bounded pool-adjacent-violators (isotonic)
 * placement so all placed labels stay within `[minY, maxY]` and strictly maintain at least
 * `minGap` spacing. When more items are supplied than fit at `minGap`, selects a subset
 * (preferring higher `priority` items, then evenly spaced entries) instead of compressing.
 */
export function repelVerticalLabels(items, { minY = 12, maxY = 300, minGap = 13 } = {}) {
  if (!Array.isArray(items) || !items.length) return [];
  const loBound = Math.min(minY, maxY);
  const hiBound = Math.max(minY, maxY);
  const safeMinGap = Math.max(0, Number.isFinite(minGap) ? minGap : 13);
  const sorted = items.map((item, idx) => {
    const rawY = Number.isFinite(item.y) ? item.y : (Number.isFinite(item.ay) ? item.ay : loBound);
    const priority = Number.isFinite(item.priority) ? item.priority : 0;
    return { item, idx, targetY: rawY, priority };
  });
  sorted.sort((a, b) => (a.targetY - b.targetY) || (a.idx - b.idx));

  let active = sorted;
  const span = hiBound - loBound;
  if (active.length > 1 && safeMinGap > 0 && (active.length - 1) * safeMinGap > span) {
    const maxFit = Math.max(1, Math.floor(span / safeMinGap) + 1);
    const byPriority = new Map();
    for (const entry of active) {
      let grp = byPriority.get(entry.priority);
      if (!grp) {
        grp = [];
        byPriority.set(entry.priority, grp);
      }
      grp.push(entry);
    }
    const priLevels = [...byPriority.keys()].sort((a, b) => b - a);
    const chosen = [];
    for (const level of priLevels) {
      const grp = byPriority.get(level);
      const remain = maxFit - chosen.length;
      if (remain <= 0) break;
      if (grp.length <= remain) {
        chosen.push(...grp);
      } else {
        chosen.push(...selectEvenlySpaced(grp, remain));
      }
    }
    chosen.sort((a, b) => (a.targetY - b.targetY) || (a.idx - b.idx));
    active = chosen;
  }

  const n = active.length;
  if (n === 1) {
    const clamped = Math.max(loBound, Math.min(hiBound, active[0].targetY));
    return [{ ...active[0].item, targetY: active[0].targetY, y: clamped }];
  }

  const gap = safeMinGap;
  const blocks = [];
  for (let i = 0; i < n; i++) {
    const z = active[i].targetY - i * gap;
    const block = { start: i, end: i, sumZ: z, count: 1, u: 0 };
    const clampBlock = (b) => {
      const mean = b.sumZ / b.count;
      const minU = loBound - b.start * gap;
      const maxU = hiBound - b.end * gap;
      b.u = Math.max(minU, Math.min(maxU, mean));
    };
    clampBlock(block);
    blocks.push(block);
    while (blocks.length >= 2 && blocks[blocks.length - 2].u > blocks[blocks.length - 1].u) {
      const b2 = blocks.pop();
      const b1 = blocks[blocks.length - 1];
      b1.end = b2.end;
      b1.sumZ += b2.sumZ;
      b1.count += b2.count;
      clampBlock(b1);
    }
  }

  const out = new Array(n);
  for (const b of blocks) {
    for (let i = b.start; i <= b.end; i++) {
      const finalY = Math.max(loBound, Math.min(hiBound, b.u + i * gap));
      out[i] = { ...active[i].item, targetY: active[i].targetY, y: finalY };
    }
  }
  return out;
}

function boxesOverlapArea(a, b, pad = 0) {
  const ox = Math.min(a.x + a.w + pad, b.x + b.w) - Math.max(a.x - pad, b.x);
  if (ox <= 0) return 0;
  const oy = Math.min(a.y + a.h + pad, b.y + b.h) - Math.max(a.y - pad, b.y);
  if (oy <= 0) return 0;
  return ox * oy;
}

function nearestPointOnBox(px, py, box) {
  const cx = Math.max(box.x, Math.min(box.x + box.w, px));
  const cy = Math.max(box.y, Math.min(box.y + box.h, py));
  return { x: cx, y: cy };
}

/**
 * Greedily place 2D point labels from candidate offsets avoiding already-placed label boxes
 * and optional obstacles while staying strictly inside `[minX, maxX] × [minY, maxY]`.
 * Oversized labels are truncated to fit within horizontal bounds, and any label with no
 * collision-free in-bounds placement is omitted rather than overlapping an existing label.
 */
export function placeLabelsWithoutOverlap(
  candidates,
  { minX = 0, maxX = 640, minY = 0, maxY = 360, pad = 2, obstacles = [], ctx = null } = {},
) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const spanW = maxX - minX;
  const spanH = maxY - minY;
  if (spanW <= 0 || spanH <= 0) return [];
  const availW = Math.min(spanW, Math.max(12, spanW - 2 * pad));

  const ordered = candidates.some((c) => Number.isFinite(c?.priority))
    ? candidates
      .map((item, idx) => ({ item, idx, pri: Number.isFinite(item?.priority) ? item.priority : 0 }))
      .sort((a, b) => (b.pri - a.pri) || (a.idx - b.idx))
      .map((entry) => entry.item)
    : candidates;

  const placedBoxes = [];
  const obstacleBoxes = (Array.isArray(obstacles) ? obstacles : []).map((ob) => {
    if (Number.isFinite(ob.r)) {
      return { x: ob.x - ob.r, y: ob.y - ob.r, w: ob.r * 2, h: ob.r * 2 };
    }
    return { x: ob.x, y: ob.y, w: ob.w, h: ob.h };
  });

  const result = [];
  for (const item of ordered) {
    let text = String(item.text ?? '');
    let w = Math.max(6, Number.isFinite(item.width) ? item.width : text.length * 6);
    const h = Math.max(8, Number.isFinite(item.height) ? item.height : 11);
    if (h > spanH + 1e-6) continue;
    if (w > availW) {
      if (ctx && typeof ctx.measureText === 'function') {
        text = truncateTextToWidth(ctx, text, availW);
        w = Math.min(availW, Math.max(6, measureLabelWidth(ctx, text, 6)));
      } else {
        const charW = text.length > 0 ? w / text.length : 6;
        const maxChars = Math.max(1, Math.floor(availW / Math.max(1, charW)));
        if (text.length > maxChars) {
          const slice = text.slice(0, Math.max(1, maxChars - 1));
          const trimmed = slice.replace(/[\s_\-/]+$/, '') || slice;
          text = maxChars <= 1 ? '…' : `${trimmed}…`;
        }
        w = availW;
      }
    }

    const off = Number.isFinite(item.offset) ? item.offset : 5;
    const ax = item.x;
    const ay = item.y;

    const attempts = [
      { dx: off, dy: -3, align: 'left' },
      { dx: off + 2, dy: 3, align: 'left' },
      { dx: -off, dy: -3, align: 'right' },
      { dx: off, dy: h + 3, align: 'left' },
      { dx: -off, dy: h + 3, align: 'right' },
      { dx: -off - 2, dy: 3, align: 'right' },
      { dx: 0, dy: -(off + 4), align: 'center' },
      { dx: 0, dy: h + off + 3, align: 'center' },
    ];
    for (const ring of [14, 26, 38, 52]) {
      const d = off + ring;
      const diag = Math.round(d * 0.72);
      attempts.push(
        { dx: diag, dy: -diag, align: 'left' },
        { dx: -diag, dy: -diag, align: 'right' },
        { dx: diag, dy: diag + h * 0.5, align: 'left' },
        { dx: -diag, dy: diag + h * 0.5, align: 'right' },
        { dx: d, dy: 3, align: 'left' },
        { dx: -d, dy: 3, align: 'right' },
        { dx: 0, dy: -d, align: 'center' },
        { dx: 0, dy: d + h * 0.6, align: 'center' },
      );
    }

    const toPlacement = (cand, clampToBounds) => {
      let lx = ax + cand.dx;
      let ly = ay + cand.dy;
      let bx = cand.align === 'left' ? lx : (cand.align === 'right' ? lx - w : lx - w / 2);
      let by = ly - h + 2;
      if (clampToBounds) {
        const clampedBx = Math.max(minX, Math.min(Math.max(minX, maxX - w), bx));
        const clampedBy = Math.max(minY, Math.min(Math.max(minY, maxY - h), by));
        lx += clampedBx - bx;
        ly += clampedBy - by;
        bx = clampedBx;
        by = clampedBy;
      }
      const inBounds = bx >= minX - 1e-6 && bx + w <= maxX + 1e-6 && by >= minY - 1e-6 && by + h <= maxY + 1e-6;
      const box = { x: bx, y: by, w, h };
      let labelOverlap = 0;
      for (let i = 0; i < placedBoxes.length; i++) {
        labelOverlap += boxesOverlapArea(box, placedBoxes[i], pad);
      }
      let obstacleOverlap = 0;
      for (let i = 0; i < obstacleBoxes.length; i++) {
        obstacleOverlap += boxesOverlapArea(box, obstacleBoxes[i], pad);
      }
      const near = nearestPointOnBox(ax, ay, box);
      const dist = Math.hypot(near.x - ax, near.y - ay);
      return { lx, ly, align: cand.align, box, inBounds, labelOverlap, obstacleOverlap, dist, leaderX: near.x, leaderY: near.y };
    };

    let chosen = null;
    let bestClearOfLabels = null;
    for (let pass = 0; pass < 2 && !chosen; pass++) {
      const clamp = pass === 1;
      for (let i = 0; i < attempts.length; i++) {
        const p = toPlacement(attempts[i], clamp);
        if (!p.inBounds || p.labelOverlap > 0) continue;
        if (p.obstacleOverlap === 0) {
          chosen = p;
          break;
        }
        if (
          !bestClearOfLabels
          || p.obstacleOverlap < bestClearOfLabels.obstacleOverlap - 1e-6
          || (Math.abs(p.obstacleOverlap - bestClearOfLabels.obstacleOverlap) <= 1e-6 && p.dist < bestClearOfLabels.dist)
        ) {
          bestClearOfLabels = p;
        }
      }
    }

    const picked = chosen || bestClearOfLabels;
    if (!picked) continue;
    placedBoxes.push(picked.box);
    result.push({
      ...item,
      text,
      width: w,
      lx: picked.lx,
      ly: picked.ly,
      align: picked.align,
      box: picked.box,
      leaderX: picked.leaderX,
      leaderY: picked.leaderY,
      displaced: picked.dist > off + 6,
    });
  }
  return result;
}

function drawAxes(ctx, pad, w, h, palette, { xLabel = '', yLabel = '', title = '' } = {}) {
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  if (title) {
    ctx.textAlign = 'left';
    ctx.fillText(title, pad.left, pad.top - 10);
  }

  ctx.fillStyle = palette.textMuted;
  ctx.font = '11px system-ui, sans-serif';
  if (xLabel) {
    ctx.textAlign = 'center';
    ctx.fillText(xLabel, pad.left + plotW / 2, h - 8);
  }
  if (yLabel) {
    ctx.save();
    ctx.translate(14, pad.top + plotH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.fillText(yLabel, 0, 0);
    ctx.restore();
  }
  return { plotW, plotH };
}

/** Render per-base Phred quality curve with IQR ribbon and Q20/Q30 thresholds. */
export function drawPerBaseQuality(canvas, perBaseQuality, { palette = readGenomicsPalette(), title = 'Per-base Phred quality' } = {}) {
  const { ctx, width, height } = prepareCanvas(canvas);
  const pad = { top: 28, right: 20, bottom: 38, left: 48 };
  const { plotW, plotH } = drawAxes(ctx, pad, width, height, palette, {
    title,
    xLabel: 'Position in read (bp)',
    yLabel: 'Phred quality (Q)',
  });
  if (!perBaseQuality.length) return;

  const maxX = Math.max(1, perBaseQuality[perBaseQuality.length - 1].position);
  let maxY = 42;
  for (let i = 0; i < perBaseQuality.length; i++) {
    const candidate = perBaseQuality[i].q75 + 2;
    if (candidate > maxY) maxY = candidate;
  }
  const sx = (x) => pad.left + ((x - 1) / Math.max(1, maxX - 1)) * plotW;
  const sy = (y) => pad.top + plotH - (Math.min(maxY, Math.max(0, y)) / maxY) * plotH;

  // Threshold reference bands & gridlines
  ctx.save();
  ctx.setLineDash([4, 4]);
  for (const [qVal, color, label] of [
    [20, palette.qualityLow, 'Q20'],
    [28, palette.qualityMid, 'Q28'],
    [30, palette.qualityHigh, 'Q30'],
  ]) {
    const y = sy(qVal);
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(label, pad.left - 6, y + 3);
  }
  ctx.restore();

  // IQR band (Q25..Q75)
  ctx.save();
  ctx.fillStyle = palette.primary;
  ctx.globalAlpha = 0.22;
  ctx.beginPath();
  perBaseQuality.forEach((d, idx) => {
    const x = sx(d.position);
    const y = sy(d.q75);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  for (let i = perBaseQuality.length - 1; i >= 0; i--) {
    ctx.lineTo(sx(perBaseQuality[i].position), sy(perBaseQuality[i].q25));
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // Median line
  ctx.strokeStyle = palette.qualityHigh;
  ctx.lineWidth = 2;
  ctx.beginPath();
  perBaseQuality.forEach((d, idx) => {
    const x = sx(d.position);
    const y = sy(d.median);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // Mean line
  ctx.strokeStyle = palette.primary;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  perBaseQuality.forEach((d, idx) => {
    const x = sx(d.position);
    const y = sy(d.mean);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // X ticks
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'center';
  const tickCount = Math.min(8, maxX);
  for (let i = 0; i <= tickCount; i++) {
    const pos = Math.max(1, Math.round(1 + ((maxX - 1) * i) / Math.max(1, tickCount)));
    ctx.fillText(String(pos), sx(pos), pad.top + plotH + 14);
  }
}

/** Render per-base A/C/G/T composition lines. */
export function drawBaseComposition(canvas, perBaseComposition, { palette = readGenomicsPalette(), title = 'Per-base sequence content' } = {}) {
  const { ctx, width, height } = prepareCanvas(canvas);
  const pad = { top: 28, right: 20, bottom: 38, left: 48 };
  const { plotW, plotH } = drawAxes(ctx, pad, width, height, palette, {
    title,
    xLabel: 'Position in read (bp)',
    yLabel: 'Base fraction (%)',
  });
  if (!perBaseComposition.length) return;

  const maxX = Math.max(1, perBaseComposition[perBaseComposition.length - 1].position);
  const sx = (x) => pad.left + ((x - 1) / Math.max(1, maxX - 1)) * plotW;
  const sy = (frac) => pad.top + plotH - frac * plotH;

  for (const pct of [0.25, 0.5, 0.75]) {
    const y = sy(pct);
    ctx.strokeStyle = palette.border;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(`${Math.round(pct * 100)}%`, pad.left - 6, y + 3);
  }

  for (const [key, color, label, idx] of [
    ['a', palette.baseA, 'A', 0],
    ['c', palette.baseC, 'C', 1],
    ['g', palette.baseG, 'G', 2],
    ['t', palette.baseT, 'T', 3],
  ]) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    perBaseComposition.forEach((d, i) => {
      const x = sx(d.position);
      const y = sy(d[key]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    const lx = width - pad.right - (4 - idx) * 34;
    ctx.fillStyle = color;
    ctx.fillRect(lx, 11, 10, 8);
    ctx.fillStyle = palette.text;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(label, lx + 14, 19);
  }

  // Numeric X-axis position ticks matching drawPerBaseQuality
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px system-ui, sans-serif';
  const tickCount = maxX <= 1 ? 0 : Math.min(8, maxX - 1);
  let lastPos = -1;
  for (let i = 0; i <= tickCount; i++) {
    const pos = maxX <= 1 ? 1 : Math.round(1 + ((maxX - 1) * i) / tickCount);
    if (pos === lastPos) continue;
    lastPos = pos;
    const tx = sx(pos);
    ctx.textAlign = i === 0 && tickCount > 0 ? 'left' : (i === tickCount && tickCount > 0 ? 'right' : 'center');
    ctx.fillText(String(pos), tx, pad.top + plotH + 14);
  }
}

/** Render a generic bar histogram (for GC%, read length, VCF QUAL/DP, chromosome counts). */
export function drawBarHistogram(
  canvas,
  bars,
  { palette = readGenomicsPalette(), title = '', xLabel = '', yLabel = 'Count', color, emptyMessage } = {},
) {
  const { ctx, width, height } = prepareCanvas(canvas);
  const pad = { top: 28, right: 20, bottom: 42, left: 56 };
  const { plotW, plotH } = drawAxes(ctx, pad, width, height, palette, { title, xLabel, yLabel });
  if (!bars.length) {
    const msg = emptyMessage || 'No non-empty values available in this dataset.';
    ctx.fillStyle = palette.textMuted;
    ctx.font = '12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    const maxLineW = Math.max(80, plotW - 24);
    const words = String(msg).split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = '';
    for (const word of words) {
      const next = cur ? `${cur} ${word}` : word;
      if (cur && measureLabelWidth(ctx, next, 6.5) > maxLineW) {
        lines.push(cur);
        cur = word;
      } else {
        cur = next;
      }
    }
    if (cur) lines.push(cur);
    const lineH = 16;
    const startY = pad.top + plotH / 2 - ((lines.length - 1) * lineH) / 2 + 4;
    lines.forEach((line, idx) => {
      ctx.fillText(line, pad.left + plotW / 2, startY + idx * lineH);
    });
    return;
  }

  let maxCount = 1;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].value > maxCount) maxCount = bars[i].value;
  }
  const barW = Math.max(2, plotW / bars.length - 1);
  ctx.fillStyle = color || palette.primary;

  bars.forEach((b, i) => {
    const x = pad.left + (i / bars.length) * plotW;
    const h = (b.value / maxCount) * (plotH - 4);
    ctx.fillRect(x, pad.top + plotH - h, barW, h);
  });

  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'right';
  for (const frac of [0, 0.5, 1]) {
    const y = pad.top + plotH - frac * (plotH - 4);
    ctx.fillText(String(Math.round(maxCount * frac)), pad.left - 6, y + 3);
  }

  const step = Math.max(1, Math.ceil(bars.length / 8));
  let lastRight = -Infinity;
  for (let i = 0; i < bars.length; i += step) {
    const lbl = String(bars[i].label);
    const lblW = measureLabelWidth(ctx, lbl, 6);
    const x = pad.left + ((i + 0.5) / bars.length) * plotW;
    let align = 'center';
    let drawX = x;
    let leftEdge = x - lblW / 2;
    let rightEdge = x + lblW / 2;
    if (rightEdge > width - 6) {
      align = 'right';
      drawX = Math.min(width - 6, pad.left + plotW);
      rightEdge = drawX;
      leftEdge = drawX - lblW;
    } else if (leftEdge < 4) {
      align = 'left';
      drawX = Math.max(4, pad.left);
      leftEdge = drawX;
      rightEdge = drawX + lblW;
    }
    if (leftEdge < lastRight + 4) continue;
    ctx.textAlign = align;
    ctx.fillText(lbl, drawX, pad.top + plotH + 14);
    lastRight = rightEdge;
  }
}

/** Render a 4-channel Sanger AB1 chromatogram with trim shading and quality bars. */
export function drawSangerTrace(
  canvas,
  ab1,
  {
    palette = readGenomicsPalette(),
    trim = null,
    secondaryCalls = [],
    windowStart = 0,
    windowBases = 80,
    title = 'Sanger chromatogram',
  } = {},
) {
  const { ctx, width, height } = prepareCanvas(canvas);
  const pad = { top: 34, right: 16, bottom: 32, left: 42 };
  const { plotW, plotH } = drawAxes(ctx, pad, width, height, palette, {
    title,
    xLabel: 'Raw base position',
    yLabel: 'Fluorescence',
  });

  const nBases = ab1.sequence.length;
  const startBase = Math.max(0, Math.min(windowStart, Math.max(0, nBases - 1)));
  const endBase = Math.min(nBases - 1, startBase + Math.max(10, windowBases) - 1);
  const startSample = Math.max(0, (ab1.peakLocations[startBase] ?? 0) - 12);
  const endSample = Math.min(ab1.traceLength - 1, (ab1.peakLocations[endBase] ?? ab1.traceLength - 1) + 12);
  const sampleSpan = Math.max(1, endSample - startSample);

  const traceTop = pad.top + 30;
  const traceH = Math.max(60, plotH - 34);
  let maxSignal = 100;
  for (const base of ['A', 'C', 'G', 'T']) {
    const arr = ab1.channels[base];
    for (let s = startSample; s <= endSample; s++) {
      if (arr[s] > maxSignal) maxSignal = arr[s];
    }
  }

  const sx = (sample) => pad.left + ((sample - startSample) / sampleSpan) * plotW;
  const sy = (val) => traceTop + traceH - (Math.max(0, val) / maxSignal) * traceH;

  // Shade trimmed-off ends
  if (trim && trim.trimmedLength > 0) {
    ctx.save();
    ctx.fillStyle = palette.border;
    ctx.globalAlpha = 0.25;
    if (startBase < trim.start) {
      const xEnd = sx(ab1.peakLocations[Math.min(endBase, trim.start)] ?? startSample);
      ctx.fillRect(pad.left, pad.top, Math.max(0, xEnd - pad.left), plotH);
    }
    if (endBase >= trim.end) {
      const xStart = sx(ab1.peakLocations[Math.max(startBase, trim.end - 1)] ?? endSample);
      ctx.fillRect(xStart, pad.top, Math.max(0, pad.left + plotW - xStart), plotH);
    }
    ctx.restore();
  }

  // Quality bars & base calls along top strip
  const mixedSet = new Set(secondaryCalls.filter((c) => c.isMixed).map((c) => c.index - 1));
  const baseColors = { A: palette.baseA, C: palette.baseC, G: palette.baseG, T: palette.baseT };
  for (let b = startBase; b <= endBase; b++) {
    const loc = ab1.peakLocations[b];
    if (loc < startSample || loc > endSample) continue;
    const x = sx(loc);
    if (ab1.hasQualities !== false) {
      const q = ab1.qualities[b] ?? 0;
      const barH = Math.min(18, (q / 60) * 18);
      ctx.fillStyle = q >= 30 ? palette.qualityHigh : q >= 20 ? palette.qualityMid : palette.qualityLow;
      ctx.fillRect(x - 2, pad.top + 20 - barH, 4, barH);
    }

    const ch = ab1.sequence[b];
    ctx.fillStyle = baseColors[ch] ?? palette.text;
    ctx.font = mixedSet.has(b) ? '700 11px ui-monospace, monospace' : '600 10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(mixedSet.has(b) ? `${ch}*` : ch, x, pad.top + 30);

    if (b % 10 === 0) {
      ctx.fillStyle = palette.textMuted;
      ctx.font = '9px system-ui, sans-serif';
      ctx.fillText(String(b + 1), x, pad.top + plotH + 14);
    }
  }

  // 4-channel trace lines
  for (const [base, color] of [
    ['A', palette.baseA],
    ['C', palette.baseC],
    ['G', palette.baseG],
    ['T', palette.baseT],
  ]) {
    const arr = ab1.channels[base];
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let s = startSample; s <= endSample; s++) {
      const x = sx(s);
      const y = sy(arr[s]);
      if (s === startSample) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

/** Render a circular or linear annotated plasmid map with ORFs and restriction cuts. */
export function drawPlasmidMap(
  canvas,
  record,
  {
    palette = readGenomicsPalette(),
    mode = 'circular',
    orfs = [],
    restrictionSites = [],
    showOrfs = true,
    showSites = true,
  } = {},
) {
  const { ctx, width, height } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);

  if (mode === 'linear') {
    const pad = { top: 40, right: 28, bottom: 42, left: 28 };
    const lineY = Math.round(height * 0.56);
    const spanW = Math.max(80, width - pad.left - pad.right);
    const sx = (pos) => pad.left + ((pos - 1) / Math.max(1, record.length)) * spanW;
    const minLabelX = pad.left + 2;
    const maxLabelX = width - pad.right - 2;

    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(pad.left, lineY);
    ctx.lineTo(pad.left + spanW, lineY);
    ctx.stroke();

    // Scale ticks (clamping ends to avoid canvas clipping)
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px system-ui, sans-serif';
    for (let i = 0; i <= 5; i++) {
      const pos = Math.round((record.length * i) / 5);
      const x = sx(Math.max(1, pos));
      ctx.fillRect(x, lineY - 4, 1, 8);
      ctx.textAlign = i === 0 ? 'left' : (i === 5 ? 'right' : 'center');
      ctx.fillText(`${pos.toLocaleString()} bp`, x, lineY + 16);
    }

    // Pack forward and reverse features into non-overlapping horizontal lanes (checking bars AND labels)
    ctx.font = '10px system-ui, sans-serif';
    const packStrandFeatures = (items) => {
      const prepared = items.map((f) => {
        const segs = Array.isArray(f.segments) && f.segments.length
          ? f.segments
          : [{ start: f.start, end: f.end, strand: f.strand }];
        let bx1 = Infinity;
        let bx2 = -Infinity;
        for (const seg of segs) {
          const x1 = sx(seg.start);
          const x2 = Math.max(x1 + 4, sx(seg.end));
          if (x1 < bx1) bx1 = x1;
          if (x2 > bx2) bx2 = x2;
        }
        const primarySeg = segs[0];
        const px1 = sx(primarySeg.start);
        const px2 = Math.max(px1 + 4, sx(primarySeg.end));
        const label = truncateTextToWidth(ctx, f.label, Math.min(130, spanW * 0.35));
        const lblW = measureLabelWidth(ctx, label, 6);
        const lx = Math.max(minLabelX + lblW / 2, Math.min(maxLabelX - lblW / 2, (px1 + px2) / 2));
        const spanStart = Math.min(bx1, lx - lblW / 2) - 4;
        const spanEnd = Math.max(bx2, lx + lblW / 2) + 4;
        return { f, segs, label, lx, spanStart, spanEnd };
      });
      prepared.sort((a, b) => (a.spanStart - b.spanStart) || (a.spanEnd - b.spanEnd));
      const laneEnds = [];
      for (const item of prepared) {
        let lane = 0;
        while (lane < laneEnds.length && laneEnds[lane] > item.spanStart) {
          lane += 1;
        }
        laneEnds[lane] = item.spanEnd;
        item.lane = lane;
      }
      return { placed: prepared, laneCount: laneEnds.length };
    };

    const fwdPacked = packStrandFeatures(record.features.filter((f) => f.strand >= 0));
    const revPacked = packStrandFeatures(record.features.filter((f) => f.strand < 0));
    const featLaneStep = 23;
    const titleBottomY = 34;
    const hasSites = Boolean(showSites && restrictionSites.length);
    const fwdMinY = hasSites ? (showOrfs ? 76 : 64) : (showOrfs ? 56 : 46);
    const maxFwdLanes = Math.max(1, Math.floor((lineY - 24 - fwdMinY) / featLaneStep) + 1);
    const revMaxY = height - 22;
    const maxRevLanes = Math.max(1, Math.floor((revMaxY - (lineY + 26) - 18) / featLaneStep) + 1);

    let fwdTopY = lineY - 22;
    let overflowFwd = 0;
    for (const item of fwdPacked.placed) {
      if (item.lane >= maxFwdLanes) {
        overflowFwd += 1;
        continue;
      }
      const y = lineY - 24 - item.lane * featLaneStep;
      if (y - 12 < fwdTopY) fwdTopY = y - 12;
      ctx.fillStyle = palette.strandFwd;
      for (const seg of item.segs) {
        const x1 = sx(seg.start);
        const x2 = Math.max(x1 + 4, sx(seg.end));
        ctx.fillRect(x1, y, x2 - x1, 10);
      }
      ctx.fillStyle = palette.text;
      ctx.font = '10px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(item.label, item.lx, y - 3);
    }
    if (overflowFwd > 0) {
      ctx.fillStyle = palette.textDim;
      ctx.font = '9.5px ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`+${overflowFwd} more`, pad.left + spanW, lineY - 7);
    }

    let revBottomY = lineY + 24;
    let overflowRev = 0;
    for (const item of revPacked.placed) {
      if (item.lane >= maxRevLanes) {
        overflowRev += 1;
        continue;
      }
      const y = lineY + 26 + item.lane * featLaneStep;
      if (y + 22 > revBottomY) revBottomY = y + 22;
      ctx.fillStyle = palette.strandRev;
      for (const seg of item.segs) {
        const x1 = sx(seg.start);
        const x2 = Math.max(x1 + 4, sx(seg.end));
        ctx.fillRect(x1, y, x2 - x1, 10);
      }
      ctx.fillStyle = palette.text;
      ctx.font = '10px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(item.label, item.lx, y + 20);
    }
    if (overflowRev > 0) {
      ctx.fillStyle = palette.textDim;
      ctx.font = '9.5px ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`+${overflowRev} more`, pad.left + spanW, height - 8);
    }

    if (showOrfs) {
      const fwdOrfY = Math.max(titleBottomY + 10, fwdTopY - 10);
      const revOrfY = Math.min(height - 16, revBottomY + 6);
      let drewFwdOrf = false;
      orfs.slice(0, 12).forEach((o) => {
        const segs = Array.isArray(o.segments) && o.segments.length ? o.segments : [{ start: o.start, end: o.end }];
        const y = o.strand >= 0 ? fwdOrfY : revOrfY;
        if (o.strand >= 0) drewFwdOrf = true;
        ctx.fillStyle = palette.qualityMid;
        for (const seg of segs) {
          const x1 = sx(seg.start);
          const x2 = Math.max(x1 + 3, sx(seg.end));
          ctx.fillRect(x1, y, x2 - x1, 5);
        }
      });
      if (drewFwdOrf) fwdTopY = Math.min(fwdTopY, fwdOrfY - 4);
    }

    let overflowSites = 0;
    let siteBadgeW = 0;
    if (hasSites) {
      const sites = [...restrictionSites.slice(0, 20)].sort((a, b) => a.cutPos - b.cutPos);
      ctx.font = '9px system-ui, sans-serif';
      const siteLaneStep = 12;
      const siteMinY = 36;
      const rawSiteBaseY = Math.min(fwdTopY - 6, lineY - 26);
      const tightSites = rawSiteBaseY < siteMinY + 6;
      const siteBaseY = tightSites ? siteMinY + 8 : rawSiteBaseY;
      const maxSiteLanes = tightSites
        ? 1
        : Math.max(1, Math.floor((siteBaseY - siteMinY) / siteLaneStep) + 1);
      const laneIntervals = Array.from({ length: maxSiteLanes }, () => []);
      const minGap = 6;

      const fitsInLane = (intervals, cx, halfW) => {
        const l = cx - halfW;
        const r = cx + halfW;
        if (l < minLabelX - 0.5 || r > maxLabelX + 0.5) return false;
        for (let i = 0; i < intervals.length; i++) {
          if (!(r + minGap <= intervals[i][0] || intervals[i][1] + minGap <= l)) {
            return false;
          }
        }
        return true;
      };

      const placedSites = [];
      overflowSites = Math.max(0, restrictionSites.length - sites.length);
      for (const s of sites) {
        const x = sx(s.cutPos);
        const text = `${s.enzyme} (${s.cutPos})`;
        const lblW = measureLabelWidth(ctx, text, 5.5);
        const halfW = lblW / 2;
        const idealCx = Math.max(minLabelX + halfW, Math.min(maxLabelX - halfW, x));

        let best = null;
        for (let lane = 0; lane < maxSiteLanes; lane++) {
          const ivs = laneIntervals[lane];
          const candXs = [idealCx];
          for (let i = 0; i < ivs.length; i++) {
            candXs.push(ivs[i][1] + minGap + halfW);
            candXs.push(ivs[i][0] - minGap - halfW);
          }
          for (const cxCand of candXs) {
            if (!fitsInLane(ivs, cxCand, halfW)) continue;
            const cost = lane * 14 + Math.abs(cxCand - idealCx) * 1.1;
            if (!best || cost < best.cost) {
              best = { lane, cx: cxCand, cost };
            }
          }
        }

        if (!best) {
          overflowSites += 1;
          ctx.strokeStyle = palette.primary;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x, lineY - 10);
          ctx.lineTo(x, lineY + 10);
          ctx.stroke();
          continue;
        }
        laneIntervals[best.lane].push([best.cx - halfW, best.cx + halfW]);
        const ly = Math.max(siteMinY, siteBaseY - best.lane * siteLaneStep);
        placedSites.push({ s, x, lx: best.cx, ly, halfW, lane: best.lane, text });
      }

      if (overflowSites > 0) {
        const badgeText = `+${overflowSites} more sites`;
        ctx.fillStyle = palette.textDim;
        ctx.font = '9px ui-monospace, monospace';
        ctx.textAlign = 'right';
        siteBadgeW = measureLabelWidth(ctx, badgeText, 5.5);
        ctx.fillText(badgeText, width - pad.right, 22);
      }

      for (const ps of placedSites) {
        ctx.strokeStyle = palette.primary;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(ps.x, lineY - 10);
        ctx.lineTo(ps.x, lineY + 10);
        ctx.stroke();

        // Crisp elbow leader line from cut tick to label
        ctx.save();
        ctx.strokeStyle = palette.primary;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 0.85;
        ctx.beginPath();
        ctx.moveTo(ps.x, lineY - 10);
        ctx.lineTo(ps.x, ps.ly + 3);
        if (Math.abs(ps.lx - ps.x) > 1.5) {
          ctx.lineTo(ps.lx, ps.ly + 3);
        }
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = palette.primary;
        ctx.font = '9px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(ps.text, ps.lx, ps.ly);
      }
    }

    const titleMaxW = overflowSites > 0
      ? Math.max(60, spanW - Math.max(95, siteBadgeW + 10))
      : spanW;
    ctx.fillStyle = palette.text;
    ctx.font = '600 13px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(
      truncateTextToWidth(ctx, `${record.name} · ${record.length.toLocaleString()} bp (${record.topology})`, titleMaxW),
      pad.left,
      22,
    );
    return;
  }

  // Circular plasmid map
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.max(48, Math.min(width * 0.27, height * 0.30));
  const toAngle = (pos) => -Math.PI / 2 + ((pos - 1) / Math.max(1, record.length)) * Math.PI * 2;

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();

  // Center label
  ctx.fillStyle = palette.text;
  ctx.font = '600 13px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(truncateTextToWidth(ctx, record.name, Math.max(60, radius * 1.4)), cx, cy - 6);
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px system-ui, sans-serif';
  ctx.fillText(`${record.length.toLocaleString()} bp · ${record.topology}`, cx, cy + 12);

  const labels = [];

  // Feature arcs (render each segment individually so origin-spanning features draw across 0 bp accurately)
  record.features.forEach((f, idx) => {
    const segs = Array.isArray(f.segments) && f.segments.length ? f.segments : [{ start: f.start, end: f.end, strand: f.strand }];
    const r = Math.max(18, radius + (f.strand >= 0 ? 11 + (idx % 2) * 9 : -(11 + (idx % 2) * 9)));
    ctx.strokeStyle = f.strand >= 0 ? palette.strandFwd : palette.strandRev;
    ctx.lineWidth = 6.5;
    let sumCos = 0;
    let sumSin = 0;
    for (const seg of segs) {
      const a1 = toAngle(seg.start);
      const a2 = toAngle(seg.end);
      ctx.beginPath();
      ctx.arc(cx, cy, r, a1, a2);
      ctx.stroke();
      const segLen = Math.max(1, seg.end - seg.start);
      const segMid = (a1 + a2) / 2;
      sumCos += Math.cos(segMid) * segLen;
      sumSin += Math.sin(segMid) * segLen;
    }
    const ang = (sumCos === 0 && sumSin === 0) ? toAngle(segs[0].start) : Math.atan2(sumSin, sumCos);
    const anchorR = f.strand >= 0 ? r + 4 : radius + 4;
    const elbowR = radius + 28;
    labels.push({
      ang,
      ax: cx + Math.cos(ang) * anchorR,
      ay: cy + Math.sin(ang) * anchorR,
      ex: cx + Math.cos(ang) * elbowR,
      ey: cy + Math.sin(ang) * elbowR,
      y: cy + Math.sin(ang) * elbowR,
      text: f.label,
      color: palette.text,
      font: '10px system-ui, sans-serif',
      kind: 'feature',
      priority: 1,
    });
  });

  if (showOrfs) {
    orfs.slice(0, 10).forEach((o) => {
      const segs = Array.isArray(o.segments) && o.segments.length ? o.segments : [{ start: o.start, end: o.end }];
      ctx.strokeStyle = palette.qualityMid;
      ctx.lineWidth = 3;
      for (const seg of segs) {
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(14, radius - 24), toAngle(seg.start), toAngle(seg.end));
        ctx.stroke();
      }
    });
  }

  if (showSites) {
    restrictionSites.slice(0, 20).forEach((s) => {
      const ang = toAngle(s.cutPos);
      const ax = cx + Math.cos(ang) * (radius + 20);
      const ay = cy + Math.sin(ang) * (radius + 20);
      ctx.strokeStyle = palette.primary;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(ang) * (radius - 6), cy + Math.sin(ang) * (radius - 6));
      ctx.lineTo(ax, ay);
      ctx.stroke();
      const elbowR = radius + 28;
      labels.push({
        ang,
        ax,
        ay,
        ex: cx + Math.cos(ang) * elbowR,
        ey: cy + Math.sin(ang) * elbowR,
        y: cy + Math.sin(ang) * elbowR,
        text: `${s.enzyme} (${s.cutPos})`,
        color: palette.primary,
        font: '9px system-ui, sans-serif',
        kind: 'site',
        priority: 2,
      });
    });
  }

  // Repel left and right label columns cleanly with leader lines (restriction sites prioritized over features)
  const clippedSites = showSites ? Math.max(0, restrictionSites.length - 20) : 0;
  const rightLabels = labels.filter((l) => Math.cos(l.ang) >= 0);
  const leftLabels = labels.filter((l) => Math.cos(l.ang) < 0);
  const baseMaxFit = Math.max(1, Math.floor((height - 16 - 22) / 13) + 1);
  const maxLabelY = (clippedSites > 0 || rightLabels.length > baseMaxFit || leftLabels.length > baseMaxFit)
    ? height - 26
    : height - 16;
  const rightPlaced = repelVerticalLabels(rightLabels, { minY: 22, maxY: maxLabelY, minGap: 13 });
  const leftPlaced = repelVerticalLabels(leftLabels, { minY: 22, maxY: maxLabelY, minGap: 13 });
  const omittedLabels = (leftLabels.length - leftPlaced.length) + (rightLabels.length - rightPlaced.length) + clippedSites;

  const ringClearR = radius + 28;
  const drawRadialLabelSide = (items, isRight) => {
    for (const item of items) {
      const dy = item.y - cy;
      const dxRing = Math.abs(dy) < ringClearR ? Math.sqrt(Math.max(0, ringClearR * ringClearR - dy * dy)) : 12;
      const labelX = isRight
        ? Math.min(width - 42, Math.max(item.ex + 4, cx + dxRing + 8))
        : Math.max(42, Math.min(item.ex - 4, cx - dxRing - 8));
      const availW = isRight ? Math.max(24, width - 8 - labelX) : Math.max(24, labelX - 8);

      ctx.save();
      ctx.strokeStyle = item.kind === 'site' ? palette.primary : palette.textDim;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      ctx.moveTo(item.ax, item.ay);
      ctx.lineTo(item.ex, item.ey);
      ctx.lineTo(isRight ? labelX - 3 : labelX + 3, item.y);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = item.color;
      ctx.font = item.font;
      ctx.textAlign = isRight ? 'left' : 'right';
      ctx.fillText(truncateTextToWidth(ctx, item.text, availW), labelX, item.y + 3);
    }
  };

  drawRadialLabelSide(rightPlaced, true);
  drawRadialLabelSide(leftPlaced, false);

  if (omittedLabels > 0) {
    ctx.fillStyle = palette.textDim;
    ctx.font = '9.5px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`+${omittedLabels} more label${omittedLabels === 1 ? '' : 's'}`, width - 14, height - 10);
  }
}

/** Render Volcano or MA plot from an analyzeVolcanoTable result. */
export function drawVolcanoOrMa(canvas, analysis, { palette = readGenomicsPalette(), mode = 'volcano', showLabels = true } = {}) {
  const { ctx, width, height } = prepareCanvas(canvas);
  const pad = { top: 28, right: 24, bottom: 40, left: 54 };
  const isMa = mode === 'ma' && analysis.hasBaseMean;
  const meanLabel = analysis.baseMeanScale === 'log'
    ? (analysis.columns.baseMean || 'AveExpr')
    : `log10(${analysis.columns.baseMean || 'baseMean'})`;
  const { plotW, plotH } = drawAxes(ctx, pad, width, height, palette, {
    title: isMa ? 'MA plot' : 'Volcano plot',
    xLabel: isMa ? meanLabel : analysis.columns.log2fc || 'log2 fold change',
    yLabel: isMa ? analysis.columns.log2fc || 'log2 fold change' : `-log10(${analysis.columns.pvalue || 'p-value'})`,
  });

  let xMin;
  let xMax;
  let yMin;
  let yMax;
  if (isMa) {
    xMin = Infinity;
    xMax = -Infinity;
    for (let i = 0; i < analysis.points.length; i++) {
      const v = analysis.points[i].log10Mean;
      if (v === null) continue;
      if (v < xMin) xMin = v;
      if (v > xMax) xMax = v;
    }
    if (!Number.isFinite(xMin)) {
      xMin = 0;
      xMax = 1;
    }
    const padX = Math.max(0.2, (xMax - xMin) * 0.05);
    xMin -= padX;
    xMax += padX;
    const maxAbsFc = Math.max(1.5, Math.abs(analysis.minFc), Math.abs(analysis.maxFc));
    yMin = -maxAbsFc * 1.08;
    yMax = maxAbsFc * 1.08;
  } else {
    const maxAbsFc = Math.max(1.5, Math.abs(analysis.minFc), Math.abs(analysis.maxFc));
    xMin = -maxAbsFc * 1.08;
    xMax = maxAbsFc * 1.08;
    yMin = 0;
    yMax = Math.max(2, analysis.maxNegLog10P * 1.08);
  }

  const sx = (v) => pad.left + ((v - xMin) / Math.max(1e-9, xMax - xMin)) * plotW;
  const sy = (v) => pad.top + plotH - ((v - yMin) / Math.max(1e-9, yMax - yMin)) * plotH;

  // Threshold lines
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = palette.border;
  if (isMa) {
    for (const fc of [-analysis.fcThreshold, 0, analysis.fcThreshold]) {
      const y = sy(fc);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();
    }
  } else {
    for (const fc of [-analysis.fcThreshold, analysis.fcThreshold]) {
      const x = sx(fc);
      ctx.beginPath();
      ctx.moveTo(x, pad.top);
      ctx.lineTo(x, pad.top + plotH);
      ctx.stroke();
    }
    const pY = sy(-Math.log10(Math.max(analysis.pThreshold, 1e-300)));
    ctx.beginPath();
    ctx.moveTo(pad.left, pY);
    ctx.lineTo(pad.left + plotW, pY);
    ctx.stroke();
  }
  ctx.restore();

  // Points (non-colour shape encoding: upward/downward triangles for significant hits, circles for NS)
  const hitRegions = [];
  const sigColLabel = analysis.columns.pvalue || 'p';
  for (let i = 0; i < analysis.points.length; i++) {
    const pt = analysis.points[i];
    const xv = isMa ? pt.log10Mean : pt.log2fc;
    const yv = isMa ? pt.log2fc : pt.negLog10P;
    if (xv === null || yv === null) continue;
    const px = sx(xv);
    const py = sy(yv);
    const fcStr = `${pt.log2fc >= 0 ? '+' : ''}${pt.log2fc.toFixed(2)}`;
    const pStr = pt.pvalue !== null && pt.pvalue !== undefined ? pt.pvalue.toExponential(2) : `1e-${pt.negLog10P.toFixed(1)}`;
    const dirLabel = pt.direction === 'up' ? 'UP' : pt.direction === 'down' ? 'DOWN' : 'NS';
    if (pt.direction === 'ns') {
      ctx.fillStyle = palette.sigNs;
      ctx.globalAlpha = 0.78;
      ctx.beginPath();
      ctx.arc(px, py, 2.2, 0, Math.PI * 2);
      ctx.fill();
    } else if (pt.direction === 'up') {
      ctx.fillStyle = palette.sigUp;
      ctx.globalAlpha = 0.92;
      ctx.beginPath();
      ctx.moveTo(px, py - 3.6);
      ctx.lineTo(px + 3.2, py + 2.8);
      ctx.lineTo(px - 3.2, py + 2.8);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.fillStyle = palette.sigDown;
      ctx.globalAlpha = 0.92;
      ctx.beginPath();
      ctx.moveTo(px, py + 3.6);
      ctx.lineTo(px + 3.2, py - 2.8);
      ctx.lineTo(px - 3.2, py - 2.8);
      ctx.closePath();
      ctx.fill();
    }
    hitRegions.push({
      kind: 'point',
      x: px,
      y: py,
      r: pt.direction === 'ns' ? 2.5 : 3.6,
      priority: pt.direction === 'ns' ? 0 : 2,
      label: isMa
        ? `${pt.gene} · ${meanLabel} ${pt.log10Mean.toFixed(2)} · log2FC ${fcStr} · ${dirLabel}`
        : `${pt.gene} · log2FC ${fcStr} · ${sigColLabel} ${pStr} · ${dirLabel}`,
    });
  }
  ctx.globalAlpha = 1;
  setCanvasHitRegions(canvas, hitRegions, { width, height });

  // Top hit labels (collision-free placement inside plot bounds with subtle leader lines)
  if (showLabels) {
    ctx.font = '10px system-ui, sans-serif';
    const labelCandidates = [];
    for (const hit of analysis.topHits) {
      const xv = isMa ? hit.log10Mean : hit.log2fc;
      const yv = isMa ? hit.log2fc : hit.negLog10P;
      if (xv === null || yv === null) continue;
      const text = String(hit.gene ?? '');
      if (!text) continue;
      labelCandidates.push({
        x: sx(xv),
        y: sy(yv),
        text,
        width: measureLabelWidth(ctx, text, 6),
        height: 11,
        offset: 5,
      });
    }
    const placed = placeLabelsWithoutOverlap(labelCandidates, {
      minX: pad.left + 4,
      maxX: pad.left + plotW - 4,
      minY: pad.top + 4,
      maxY: pad.top + plotH - 4,
      pad: 2,
      ctx,
    });
    for (const p of placed) {
      if (p.displaced) {
        ctx.save();
        ctx.strokeStyle = palette.textDim;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.leaderX, p.leaderY);
        ctx.stroke();
        ctx.restore();
      }
      ctx.fillStyle = palette.text;
      ctx.textAlign = p.align;
      ctx.fillText(p.text, p.lx, p.ly);
    }
  }

  // Axis ticks
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'center';
  for (let i = 0; i <= 4; i++) {
    const v = xMin + ((xMax - xMin) * i) / 4;
    ctx.fillText(v.toFixed(1), sx(v), pad.top + plotH + 14);
  }
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const v = yMin + ((yMax - yMin) * i) / 4;
    ctx.fillText(v.toFixed(1), pad.left - 6, sy(v) + 3);
  }
}

/** Render pixel-binned GWAS Manhattan plot (scales cleanly to 1M+ variants). */
export function drawManhattanPlot(canvas, gwas, { palette = readGenomicsPalette(), showLabels = true } = {}) {
  const { ctx, width, height } = prepareCanvas(canvas);
  const pad = { top: 28, right: 20, bottom: 40, left: 54 };
  const { plotW, plotH } = drawAxes(ctx, pad, width, height, palette, {
    title: `Manhattan plot (${gwas.validRows.toLocaleString()} variants · λGC = ${gwas.lambdaGc.toFixed(3)})`,
    xLabel: 'Chromosome',
    yLabel: '-log10(p-value)',
  });

  const maxY = Math.max(8.5, gwas.maxNegLog10P * 1.08);
  const gwY = -Math.log10(gwas.genomeWideP);
  const sugY = -Math.log10(gwas.suggestiveP);
  const sx = (x) => pad.left + (x / gwas.totalSpan) * plotW;
  const sy = (y) => pad.top + plotH - (Math.min(maxY, Math.max(0, y)) / maxY) * plotH;

  // Pixel-binning grid so 1M points draw in O(N) without overdraw stalls
  const binsW = Math.max(1, Math.ceil(plotW));
  const binsH = Math.max(1, Math.ceil(plotH));
  const seen = new Uint8Array(binsW * binsH);
  const evenColor = palette.strandFwd;
  const oddColor = palette.sigNs;
  const manhattanHits = [];

  for (let i = 0; i < gwas.validRows; i++) {
    const px = Math.min(binsW - 1, Math.max(0, Math.floor((gwas.xCoords[i] / gwas.totalSpan) * binsW)));
    const py = Math.min(binsH - 1, Math.max(0, Math.floor((1 - Math.min(maxY, gwas.yCoords[i]) / maxY) * binsH)));
    const cell = py * binsW + px;
    const isHit = gwas.yCoords[i] >= gwY;
    if (seen[cell] && !isHit) continue;
    const firstInCell = !seen[cell];
    seen[cell] = 1;
    ctx.fillStyle = isHit ? palette.sigUp : gwas.chrIndices[i] % 2 === 0 ? evenColor : oddColor;
    ctx.fillRect(pad.left + px - (isHit ? 1.5 : 1), pad.top + py - (isHit ? 1.5 : 1), isHit ? 3.5 : 2.2, isHit ? 3.5 : 2.2);
    if (firstInCell) {
      const chromName = gwas.chromosomes[gwas.chrIndices[i]]?.chrom ?? `chr${gwas.chrIndices[i] + 1}`;
      manhattanHits.push({
        kind: 'point',
        x: pad.left + px,
        y: pad.top + py,
        r: isHit ? 3 : 2,
        priority: isHit ? 1 : 0,
        label: `${chromName} · -log10(p) ${gwas.yCoords[i].toFixed(2)}`,
      });
    }
  }

  // Significance lines
  ctx.save();
  ctx.setLineDash([4, 4]);
  for (const [val, color] of [[gwY, palette.sigUp], [sugY, palette.qualityMid]]) {
    const y = sy(val);
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
  }
  ctx.restore();

  // Chromosome labels
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'center';
  const labelStep = Math.max(1, Math.ceil(gwas.chromosomes.length / 22));
  gwas.chromosomes.forEach((c, idx) => {
    if (idx % labelStep === 0) {
      ctx.fillText(c.chrom, sx(c.center), pad.top + plotH + 14);
    }
  });

  // Y ticks
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const v = (maxY * i) / 4;
    ctx.fillText(v.toFixed(1), pad.left - 6, sy(v) + 3);
  }

  if (showLabels) {
    ctx.font = '10px system-ui, sans-serif';
    const labelCandidates = [];
    for (const hit of gwas.topHits.slice(0, 8)) {
      const text = String(hit.snp ?? '');
      if (!text) continue;
      labelCandidates.push({
        x: sx(hit.x),
        y: sy(hit.negLog10P),
        text,
        width: measureLabelWidth(ctx, text, 6),
        height: 11,
        offset: 5,
      });
    }
    const placed = placeLabelsWithoutOverlap(labelCandidates, {
      minX: pad.left + 4,
      maxX: pad.left + plotW - 4,
      minY: pad.top + 4,
      maxY: pad.top + plotH - 4,
      pad: 2,
      ctx,
    });
    for (const p of placed) {
      if (p.displaced) {
        ctx.save();
        ctx.strokeStyle = palette.textDim;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.leaderX, p.leaderY);
        ctx.stroke();
        ctx.restore();
      }
      ctx.fillStyle = palette.text;
      ctx.textAlign = p.align;
      ctx.fillText(p.text, p.lx, p.ly);
    }
  }

  for (const hit of gwas.topHits || []) {
    const posVal = hit.pos ?? hit.bp;
    const posStr = posVal !== undefined && posVal !== null ? `:${Number(posVal).toLocaleString()}` : '';
    manhattanHits.push({
      kind: 'point',
      x: sx(hit.x),
      y: sy(hit.negLog10P),
      r: 4,
      priority: 2,
      label: `${hit.snp} (${hit.chrom}${posStr}) · -log10(p) ${hit.negLog10P.toFixed(2)}`,
    });
  }
  setCanvasHitRegions(canvas, manhattanHits, { width, height });
}

/** Render GWAS Quantile-Quantile plot with diagonal identity reference and lambda_GC. */
export function drawQqPlot(canvas, gwas, { palette = readGenomicsPalette() } = {}) {
  const { ctx, width, height } = prepareCanvas(canvas);
  const pad = { top: 28, right: 20, bottom: 40, left: 54 };
  const { plotW, plotH } = drawAxes(ctx, pad, width, height, palette, {
    title: `QQ plot (λGC = ${gwas.lambdaGc.toFixed(3)})`,
    xLabel: 'Expected -log10(p)',
    yLabel: 'Observed -log10(p)',
  });

  let maxExp = 2;
  let maxObs = 2;
  for (let i = 0; i < gwas.qqPoints.length; i++) {
    const pt = gwas.qqPoints[i];
    if (pt.expected > maxExp) maxExp = pt.expected;
    if (pt.observed > maxObs) maxObs = pt.observed;
  }
  if (maxExp > maxObs) maxObs = maxExp;
  const sx = (v) => pad.left + (v / (maxExp * 1.05)) * plotW;
  const sy = (v) => pad.top + plotH - (v / (maxObs * 1.05)) * plotH;

  // Diagonal null line
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = palette.sigUp;
  ctx.beginPath();
  ctx.moveTo(sx(0), sy(0));
  ctx.lineTo(sx(maxExp), sy(maxExp));
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = palette.primary;
  const qqHits = [];
  for (let i = 0; i < gwas.qqPoints.length; i++) {
    const pt = gwas.qqPoints[i];
    const px = sx(pt.expected);
    const py = sy(pt.observed);
    ctx.beginPath();
    ctx.arc(px, py, 2.4, 0, Math.PI * 2);
    ctx.fill();
    qqHits.push({
      kind: 'point',
      x: px,
      y: py,
      r: 2.8,
      priority: pt.observed > pt.expected + 1 ? 1 : 0,
      label: `Expected -log10(p) ${pt.expected.toFixed(2)} · Observed ${pt.observed.toFixed(2)}`,
    });
  }
  setCanvasHitRegions(canvas, qqHits, { width, height });

  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'center';
  for (let i = 0; i <= 4; i++) {
    const v = (maxExp * i) / 4;
    ctx.fillText(v.toFixed(1), sx(v), pad.top + plotH + 14);
  }
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const v = (maxObs * i) / 4;
    ctx.fillText(v.toFixed(1), pad.left - 6, sy(v) + 3);
  }
}
