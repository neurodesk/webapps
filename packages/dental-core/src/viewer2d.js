// Interactive 2D dental radiograph <canvas> viewer:
// - Pan & zoom (wheel, drag, reset)
// - Window/level brightness & contrast adjustment
// - Draggable landmarks, click-to-place active landmark, keyboard arrow nudging
// - Touch-friendly offset magnification loupe during landmark drag
// - Vector overlay rendering (segments, polylines, circles, polygons, angles, labels)
// - Deterministic screen-space label de-collision across overlay & landmark badges
// - Full-resolution annotated PNG export with independent label layout

export function rectOverlapArea(a, b, gap = 0) {
  const ox = Math.min(a.x + a.w + gap, b.x + b.w) - Math.max(a.x - gap, b.x);
  if (ox <= 0) return 0;
  const oy = Math.min(a.y + a.h + gap, b.y + b.h) - Math.max(a.y - gap, b.y);
  if (oy <= 0) return 0;
  return ox * oy;
}

export function rectsOverlap(a, b, gap = 0) {
  return rectOverlapArea(a, b, gap) > 0;
}

function clampRectToBounds(rx, ry, w, h, bounds) {
  if (!bounds || bounds.w <= 0 || bounds.h <= 0) {
    return { x: rx, y: ry };
  }
  const maxX = Math.max(bounds.x, bounds.x + bounds.w - w);
  const maxY = Math.max(bounds.y, bounds.y + bounds.h - h);
  return {
    x: Math.max(bounds.x, Math.min(maxX, rx)),
    y: Math.max(bounds.y, Math.min(maxY, ry)),
  };
}

function nearestPointOnRect(rect, px, py) {
  return {
    x: Math.max(rect.x, Math.min(rect.x + rect.w, px)),
    y: Math.max(rect.y, Math.min(rect.y + rect.h, py)),
  };
}

function buildLabelCandidates(item, dpr) {
  const ax = item.anchorX;
  const ay = item.anchorY;
  const w = item.w;
  const h = item.h;
  const mode = item.mode || 'landmark';
  const padX = 8 * dpr;
  const padY = 6 * dpr;
  const candidates = [];

  if (mode === 'label') {
    candidates.push({ x: ax, y: ay - h + 3 * dpr, ax, ay });
  } else if (mode === 'segment') {
    candidates.push({ x: ax - w * 0.5, y: ay - h - 4 * dpr, ax, ay });
  } else {
    candidates.push({ x: ax + padX, y: ay - h - 2 * dpr, ax, ay });
  }

  // Ring 1: compact 8-neighborhood around the anchor
  candidates.push(
    { x: ax + padX, y: ay - h - 2 * dpr, ax, ay },
    { x: ax + padX, y: ay + 4 * dpr, ax, ay },
    { x: ax - padX - w, y: ay - h - 2 * dpr, ax, ay },
    { x: ax - padX - w, y: ay + 4 * dpr, ax, ay },
    { x: ax - w * 0.5, y: ay - h - padY - 2 * dpr, ax, ay },
    { x: ax - w * 0.5, y: ay + padY + 2 * dpr, ax, ay },
    { x: ax + padX + 3 * dpr, y: ay - h * 0.5, ax, ay },
    { x: ax - padX - 3 * dpr - w, y: ay - h * 0.5, ax, ay },
  );

  // For segment labels, also offer shifted anchors along the segment before spiraling away
  if (mode === 'segment' && item.segmentA && item.segmentB) {
    const sdx = item.segmentB.x - item.segmentA.x;
    const sdy = item.segmentB.y - item.segmentA.y;
    const slen = Math.hypot(sdx, sdy);
    if (slen > 28 * dpr) {
      const nx = -sdy / slen;
      const ny = sdx / slen;
      const off = 8 * dpr;
      for (const t of [0.34, 0.66, 0.22, 0.78]) {
        const px = item.segmentA.x + sdx * t;
        const py = item.segmentA.y + sdy * t;
        candidates.push(
          { x: px + nx * off - w * 0.5, y: py + ny * off - h * 0.5, ax: px, ay: py },
          { x: px - nx * off - w * 0.5, y: py - ny * off - h * 0.5, ax: px, ay: py },
        );
      }
    }
  }

  // Rings 2..7: outward stepped columns, rows, and diagonals for dense landmark clusters
  const stepY = h + 4 * dpr;
  const stepX = Math.max(18 * dpr, Math.min(w * 0.5, 42 * dpr));
  for (let ring = 1; ring <= 6; ring++) {
    const vy = ring * stepY;
    const hx = padX + ring * stepX;
    candidates.push(
      { x: ax + padX, y: ay - h * 0.5 - vy, ax, ay },
      { x: ax + padX, y: ay - h * 0.5 + vy, ax, ay },
      { x: ax - padX - w, y: ay - h * 0.5 - vy, ax, ay },
      { x: ax - padX - w, y: ay - h * 0.5 + vy, ax, ay },
      { x: ax + hx, y: ay - h * 0.5, ax, ay },
      { x: ax - hx - w, y: ay - h * 0.5, ax, ay },
      { x: ax + hx, y: ay - h * 0.5 - vy * 0.6, ax, ay },
      { x: ax + hx, y: ay - h * 0.5 + vy * 0.6, ax, ay },
      { x: ax - hx - w, y: ay - h * 0.5 - vy * 0.6, ax, ay },
      { x: ax - hx - w, y: ay - h * 0.5 + vy * 0.6, ax, ay },
      { x: ax - w * 0.5, y: ay - h - padY - vy, ax, ay },
      { x: ax - w * 0.5, y: ay + padY + vy, ax, ay },
      { x: ax + hx, y: ay - h - vy, ax, ay },
      { x: ax + hx, y: ay + vy, ax, ay },
      { x: ax - hx - w, y: ay - h - vy, ax, ay },
      { x: ax - hx - w, y: ay + vy, ax, ay },
    );
  }

  return candidates;
}

export function placeLabelRect(
  item,
  placedRects,
  { bounds = null, obstacles = [], dpr = 1, gap = 2.5 * dpr } = {},
) {
  const candidates = buildLabelCandidates(item, dpr);
  const obsGap = 1.5 * dpr;
  let best = null;

  for (let idx = 0; idx < candidates.length; idx++) {
    const cand = candidates[idx];
    const clamped = clampRectToBounds(cand.x, cand.y, item.w, item.h, bounds);
    const rect = { x: clamped.x, y: clamped.y, w: item.w, h: item.h };

    let labelOverlap = 0;
    for (let i = 0; i < placedRects.length; i++) {
      labelOverlap += rectOverlapArea(rect, placedRects[i], gap);
    }

    let obsOverlap = 0;
    for (let i = 0; i < obstacles.length; i++) {
      obsOverlap += rectOverlapArea(rect, obstacles[i], obsGap);
    }

    const nearest = nearestPointOnRect(rect, cand.ax, cand.ay);
    const edgeDist = Math.hypot(nearest.x - cand.ax, nearest.y - cand.ay);
    const score = edgeDist + idx * 0.25 * dpr;

    if (idx === 0 && labelOverlap === 0 && obsOverlap === 0) {
      best = { rect, anchorX: cand.ax, anchorY: cand.ay, nearest, edgeDist, labelOverlap, obsOverlap, score };
      break;
    }

    const isBetter =
      !best
      || (labelOverlap === 0 && best.labelOverlap > 0)
      || (labelOverlap > 0 && best.labelOverlap > 0 && labelOverlap < best.labelOverlap - 1e-6)
      || (
        Math.abs(labelOverlap - best.labelOverlap) <= 1e-6
        && (
          (obsOverlap === 0 && best.obsOverlap > 0)
          || (obsOverlap > 0 && best.obsOverlap > 0 && obsOverlap < best.obsOverlap - 1e-6)
          || (Math.abs(obsOverlap - best.obsOverlap) <= 1e-6 && score < best.score)
        )
      );

    if (isBetter) {
      best = { rect, anchorX: cand.ax, anchorY: cand.ay, nearest, edgeDist, labelOverlap, obsOverlap, score };
    }
  }

  const placedRect = best.rect;
  placedRects.push(placedRect);

  const leaderThreshold = 13 * dpr;
  const allowLeader = item.leader !== false && item.mode !== 'label';
  const displaced = allowLeader && best.edgeDist > leaderThreshold;
  let leaderStart = null;
  let leaderEnd = null;
  if (displaced) {
    const dx = best.nearest.x - best.anchorX;
    const dy = best.nearest.y - best.anchorY;
    const len = Math.hypot(dx, dy);
    const startOffset = item.dotRadius ? Math.min(item.dotRadius + 1.5 * dpr, len * 0.45) : 0;
    leaderStart = {
      x: best.anchorX + (len > 1e-6 ? (dx / len) * startOffset : 0),
      y: best.anchorY + (len > 1e-6 ? (dy / len) * startOffset : 0),
    };
    leaderEnd = best.nearest;
  }

  return {
    ...item,
    x: placedRect.x,
    y: placedRect.y,
    w: placedRect.w,
    h: placedRect.h,
    displaced,
    leaderStart,
    leaderEnd,
  };
}

export function layoutLabels(
  items,
  { bounds = null, obstacles = [], dpr = 1, gap = 2.5 * dpr, skipOffscreen = false, offscreenMargin = 16 * dpr } = {},
) {
  const inView = (item) => {
    if (!skipOffscreen || !bounds || bounds.w <= 0 || bounds.h <= 0) return true;
    const minX = bounds.x - offscreenMargin;
    const maxX = bounds.x + bounds.w + offscreenMargin;
    const minY = bounds.y - offscreenMargin;
    const maxY = bounds.y + bounds.h + offscreenMargin;
    return (
      item.anchorX >= minX
      && item.anchorX <= maxX
      && item.anchorY >= minY
      && item.anchorY <= maxY
    );
  };
  const ordered = items
    .map((item, order) => ({ item, order, priority: item.priority ?? 1 }))
    .filter((entry) => inView(entry.item))
    .sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
  const placedRects = [];
  const placedByOrder = new Map();
  for (const entry of ordered) {
    placedByOrder.set(
      entry.order,
      placeLabelRect(entry.item, placedRects, {
        bounds,
        obstacles,
        dpr,
        gap,
      }),
    );
  }
  const results = [];
  for (let i = 0; i < items.length; i++) {
    if (placedByOrder.has(i)) results.push(placedByOrder.get(i));
  }
  return results;
}

export function summarizeLandmarkReview(
  allIds,
  placedIds,
  { itemLabel = 'landmark', itemPlural = 'landmarks' } = {},
) {
  const ids = Array.isArray(allIds) ? allIds : [];
  const totalCount = ids.length;
  const placedSet = placedIds instanceof Set ? placedIds : new Set(placedIds || []);
  const untouched = ids.filter((id) => !placedSet.has(id));
  const placedCount = totalCount - untouched.length;
  const status = untouched.length === 0
    ? 'reviewed'
    : placedCount === 0
      ? 'template-unreviewed'
      : 'partially-reviewed';

  let warning = null;
  let statusPrefix = '';
  if (status === 'template-unreviewed') {
    warning = `Template positions, not reviewed: all ${totalCount} ${itemPlural} remain at default template positions (${untouched.join(', ')}). Place or adjust ${itemPlural} on the image before interpreting measurements.`;
    statusPrefix = `Template positions (not reviewed: 0/${totalCount} placed) · `;
  } else if (status === 'partially-reviewed') {
    const noun = untouched.length === 1 ? itemLabel : itemPlural;
    warning = `Template positions, not reviewed: ${untouched.length} of ${totalCount} ${noun} remain at default template positions (${untouched.join(', ')}). Review them before relying on dependent measurements.`;
    statusPrefix = `${untouched.length}/${totalCount} template ${noun} not reviewed · `;
  }

  return Object.freeze({
    status,
    placedCount,
    totalCount,
    untouchedLandmarks: Object.freeze(untouched),
    hasUntouched: untouched.length > 0,
    warning,
    statusPrefix,
  });
}

export function createRadiographViewer(canvas, {
  onSelectLandmark = null,
  onMoveLandmark = null,
  onPlacePoint = null,
  onHover = null,
  getLandmarks = () => [],
  getOverlays = () => [],
  getActiveLandmarkId = () => null,
} = {}) {
  const ctx = canvas.getContext('2d');
  let imageBitmapCanvas = null;
  let imageWidth = 0;
  let imageHeight = 0;
  let rawGray = null;
  let rawRgba = null;
  let rawMin = 0;
  let rawMax = 255;

  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let windowCenter = 0.5; // normalized [0, 1]
  let windowWidth = 1.0;  // normalized (0.05..2)
  let invert = false;

  let draggingLandmarkId = null;
  let pendingHit = null;
  let panning = false;
  let panStart = null;
  let pointerImg = null;
  let isTouchPointer = false;

  const HIT_RADIUS_CSS = 14;
  const DRAG_THRESHOLD_CSS = 3;

  function ensureOffscreen() {
    if (!imageWidth || !imageHeight) return;
    if (!imageBitmapCanvas) {
      imageBitmapCanvas = document.createElement('canvas');
    }
    imageBitmapCanvas.width = imageWidth;
    imageBitmapCanvas.height = imageHeight;
    const octx = imageBitmapCanvas.getContext('2d');
    const imgData = octx.createImageData(imageWidth, imageHeight);
    const out = imgData.data;

    if (rawGray && (windowCenter !== 0.5 || windowWidth !== 1.0 || invert)) {
      const span = rawMax > rawMin ? rawMax - rawMin : 1;
      const lo = rawMin + (windowCenter - 0.5 * windowWidth) * span;
      const hi = rawMin + (windowCenter + 0.5 * windowWidth) * span;
      const denom = hi > lo ? hi - lo : 1;
      for (let i = 0; i < imageWidth * imageHeight; i++) {
        let t = Math.max(0, Math.min(1, (rawGray[i] - lo) / denom));
        if (invert) t = 1 - t;
        const b = Math.round(t * 255);
        const o = i * 4;
        out[o] = b;
        out[o + 1] = b;
        out[o + 2] = b;
        out[o + 3] = 255;
      }
    } else if (rawRgba) {
      out.set(rawRgba);
    }
    octx.putImageData(imgData, 0, 0);
  }

  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    return { w, h, dpr };
  }

  function getFitTransform(w, h) {
    if (!imageWidth || !imageHeight) {
      return { scale: 1, ox: 0, oy: 0 };
    }
    const baseScale = Math.min((w - 16) / imageWidth, (h - 16) / imageHeight);
    const scale = Math.max(0.05, baseScale * zoom);
    const ox = 0.5 * (w - imageWidth * scale) + panX;
    const oy = 0.5 * (h - imageHeight * scale) + panY;
    return { scale, ox, oy };
  }

  function screenToImage(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const dpr = canvas.width / Math.max(1, rect.width);
    const sx = (clientX - rect.left) * dpr;
    const sy = (clientY - rect.top) * dpr;
    const { scale, ox, oy } = getFitTransform(canvas.width, canvas.height);
    return {
      x: (sx - ox) / scale,
      y: (sy - oy) / scale,
      sx,
      sy,
      dpr,
    };
  }

  function clampToImage(pt) {
    return {
      x: Math.max(0, Math.min(imageWidth - 1, pt.x)),
      y: Math.max(0, Math.min(imageHeight - 1, pt.y)),
    };
  }

  function findHitLandmark(clientX, clientY, activeId = null) {
    const { sx, sy, dpr } = screenToImage(clientX, clientY);
    const { scale, ox, oy } = getFitTransform(canvas.width, canvas.height);
    const threshold = HIT_RADIUS_CSS * dpr;
    const skipOtherTemplates = Boolean(activeId && onPlacePoint);
    let best = null;
    let bestDist = threshold;
    for (const lm of getLandmarks()) {
      if (!Number.isFinite(lm.x) || !Number.isFinite(lm.y)) continue;
      if (skipOtherTemplates && lm.template && lm.id !== activeId) continue;
      const lx = ox + lm.x * scale;
      const ly = oy + lm.y * scale;
      const d = Math.hypot(sx - lx, sy - ly);
      if (d <= bestDist) {
        bestDist = d;
        best = lm;
      }
    }
    return best;
  }

  function drawOverlaysOn(targetCtx, ox, oy, scale, dpr, customLandmarks = null, customOverlays = null) {
    const toX = (x) => ox + x * scale;
    const toY = (y) => oy + y * scale;
    const overlaysToDraw = customOverlays ?? getOverlays();
    const landmarksToDraw = customLandmarks ?? getLandmarks();
    const pendingLabels = [];
    const dotObstacles = [];

    // Pass 1: vector overlay geometry (collect all overlay labels for unified de-collision)
    for (const ov of overlaysToDraw) {
      targetCtx.save();
      targetCtx.strokeStyle = ov.color || '#22c55e';
      targetCtx.fillStyle = ov.fill || ov.color || '#22c55e';
      targetCtx.lineWidth = (ov.width || 1.75) * dpr;
      if (ov.dash) targetCtx.setLineDash(ov.dash.map((v) => v * dpr));

      if (ov.type === 'segment' && ov.a && ov.b) {
        const ax = toX(ov.a.x);
        const ay = toY(ov.a.y);
        const bx = toX(ov.b.x);
        const by = toY(ov.b.y);
        targetCtx.beginPath();
        targetCtx.moveTo(ax, ay);
        targetCtx.lineTo(bx, by);
        targetCtx.stroke();
        if (ov.label) {
          const t = Number.isFinite(ov.labelT) ? ov.labelT : 0.5;
          pendingLabels.push({
            text: ov.label,
            anchorX: ax + (bx - ax) * t,
            anchorY: ay + (by - ay) * t,
            segmentA: { x: ax, y: ay },
            segmentB: { x: bx, y: by },
            accent: ov.color || '#22c55e',
            mode: 'segment',
            priority: 2,
          });
        }
      } else if (ov.type === 'polyline' && Array.isArray(ov.points) && ov.points.length >= 2) {
        targetCtx.beginPath();
        targetCtx.moveTo(toX(ov.points[0].x), toY(ov.points[0].y));
        for (let i = 1; i < ov.points.length; i++) {
          targetCtx.lineTo(toX(ov.points[i].x), toY(ov.points[i].y));
        }
        if (ov.closed) targetCtx.closePath();
        if (ov.fillAlpha) {
          targetCtx.globalAlpha = ov.fillAlpha;
          targetCtx.fill();
          targetCtx.globalAlpha = 1;
        }
        targetCtx.stroke();
      } else if (ov.type === 'circle' && ov.center && Number.isFinite(ov.radius)) {
        targetCtx.beginPath();
        targetCtx.arc(toX(ov.center.x), toY(ov.center.y), ov.radius * scale, 0, Math.PI * 2);
        targetCtx.stroke();
      } else if (ov.type === 'rect' && Number.isFinite(ov.x)) {
        const rx = toX(ov.x);
        const ry = toY(ov.y);
        const rw = ov.w * scale;
        const rh = ov.h * scale;
        if (ov.fillAlpha) {
          targetCtx.globalAlpha = ov.fillAlpha;
          targetCtx.fillRect(rx, ry, rw, rh);
          targetCtx.globalAlpha = 1;
        }
        targetCtx.strokeRect(rx, ry, rw, rh);
      } else if (ov.type === 'label' && ov.point && ov.text) {
        pendingLabels.push({
          text: ov.text,
          anchorX: toX(ov.point.x),
          anchorY: toY(ov.point.y),
          accent: ov.color || '#f8fafc',
          mode: 'label',
          priority: 0,
        });
      }
      targetCtx.restore();
    }

    // Pass 1b: landmark dots (collect landmark badges and dot obstacle boxes)
    const activeId = customLandmarks ? null : getActiveLandmarkId();
    for (const lm of landmarksToDraw) {
      if (!Number.isFinite(lm.x) || !Number.isFinite(lm.y)) continue;
      const x = toX(lm.x);
      const y = toY(lm.y);
      const isActive = lm.id === activeId || lm.id === draggingLandmarkId;
      const r = (isActive ? 6 : 4.5) * dpr;

      targetCtx.save();
      targetCtx.beginPath();
      targetCtx.arc(x, y, r, 0, Math.PI * 2);
      targetCtx.fillStyle = lm.color || (isActive ? '#f59e0b' : '#22c55e');
      targetCtx.fill();
      targetCtx.lineWidth = 1.75 * dpr;
      targetCtx.strokeStyle = '#0f172a';
      targetCtx.stroke();
      targetCtx.restore();

      const obsPad = r + 1.5 * dpr;
      dotObstacles.push({
        x: x - obsPad,
        y: y - obsPad,
        w: obsPad * 2,
        h: obsPad * 2,
      });

      if (lm.label) {
        pendingLabels.push({
          text: lm.label,
          anchorX: x,
          anchorY: y,
          dotRadius: r,
          accent: lm.color || '#e2e8f0',
          mode: 'landmark',
          priority: 1,
        });
      }
    }

    if (pendingLabels.length === 0) return;

    // Pass 2: measure, de-collide, draw subtle leader lines, then draw opaque badges on top
    targetCtx.save();
    const fontPx = Math.round(11 * dpr);
    targetCtx.font = `600 ${fontPx}px Inter, system-ui, sans-serif`;
    const padX = 4 * dpr;
    const badgeH = 15 * dpr;

    const measured = pendingLabels.map((item) => {
      const metrics = targetCtx.measureText(item.text);
      return {
        ...item,
        w: metrics.width + padX * 2,
        h: badgeH,
      };
    });

    const canvasW = targetCtx.canvas?.width || 0;
    const canvasH = targetCtx.canvas?.height || 0;
    const margin = 4 * dpr;
    const bounds = canvasW > 0 && canvasH > 0
      ? {
          x: margin,
          y: margin,
          w: Math.max(1, canvasW - margin * 2),
          h: Math.max(1, canvasH - margin * 2),
        }
      : null;

    const placed = layoutLabels(measured, {
      bounds,
      obstacles: dotObstacles,
      dpr,
      skipOffscreen: true,
    });

    // Subtle leader lines first (behind badges)
    for (const item of placed) {
      if (!item.displaced || !item.leaderStart || !item.leaderEnd) continue;
      targetCtx.save();
      targetCtx.strokeStyle = item.accent || '#e2e8f0';
      targetCtx.globalAlpha = 0.65;
      targetCtx.lineWidth = Math.max(1, 0.9 * dpr);
      targetCtx.beginPath();
      targetCtx.moveTo(item.leaderStart.x, item.leaderStart.y);
      targetCtx.lineTo(item.leaderEnd.x, item.leaderEnd.y);
      targetCtx.stroke();
      targetCtx.restore();
    }

    // Opaque label pills on top
    for (const item of placed) {
      drawLabelBadgeRect(targetCtx, item.text, item.x, item.y, item.w, item.h, padX, dpr, item.accent);
    }
    targetCtx.restore();
  }

  function drawLabelBadgeRect(targetCtx, text, rx, ry, rw, rh, padX, dpr, accent) {
    targetCtx.save();
    targetCtx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    targetCtx.fillRect(rx, ry, rw, rh);
    targetCtx.fillStyle = accent || '#f8fafc';
    targetCtx.fillText(text, rx + padX, ry + rh - 3 * dpr);
    targetCtx.restore();
  }

  function drawLoupe(w, h, dpr) {
    if (!draggingLandmarkId || !pointerImg || !imageBitmapCanvas) return;
    const radius = 52 * dpr;
    const mag = 3.5;
    const offsetX = isTouchPointer ? -radius * 1.4 : radius * 1.3;
    const offsetY = isTouchPointer ? -radius * 1.5 : -radius * 1.3;
    const { scale, ox, oy } = getFitTransform(w, h);
    let cx = ox + pointerImg.x * scale + offsetX;
    let cy = oy + pointerImg.y * scale + offsetY;
    cx = Math.max(radius + 8 * dpr, Math.min(w - radius - 8 * dpr, cx));
    cy = Math.max(radius + 8 * dpr, Math.min(h - radius - 8 * dpr, cy));

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = '#020617';
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

    const srcHalf = radius / mag;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
      imageBitmapCanvas,
      pointerImg.x - srcHalf,
      pointerImg.y - srcHalf,
      srcHalf * 2,
      srcHalf * 2,
      cx - radius,
      cy - radius,
      radius * 2,
      radius * 2,
    );

    // Crosshair
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.25 * dpr;
    ctx.beginPath();
    ctx.moveTo(cx - 10 * dpr, cy);
    ctx.lineTo(cx + 10 * dpr, cy);
    ctx.moveTo(cx, cy - 10 * dpr);
    ctx.lineTo(cx, cy + 10 * dpr);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 2 * dpr;
    ctx.stroke();
    ctx.restore();
  }

  function render() {
    const { w, h, dpr } = resizeCanvas();
    ctx.save();
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#090d16';
    ctx.fillRect(0, 0, w, h);

    if (imageBitmapCanvas && imageWidth > 0 && imageHeight > 0) {
      const { scale, ox, oy } = getFitTransform(w, h);
      ctx.imageSmoothingEnabled = scale < 2.5;
      ctx.drawImage(imageBitmapCanvas, ox, oy, imageWidth * scale, imageHeight * scale);
      drawOverlaysOn(ctx, ox, oy, scale, dpr);
      drawLoupe(w, h, dpr);
    }
    ctx.restore();
  }

  function handlePointerDown(e) {
    if (!imageWidth || !imageHeight) return;
    isTouchPointer = e.pointerType === 'touch';
    canvas.setPointerCapture?.(e.pointerId);

    if (e.button === 1 || e.altKey || e.shiftKey) {
      panning = true;
      panStart = { x: e.clientX, y: e.clientY, panX, panY };
      return;
    }

    const activeId = getActiveLandmarkId();
    const pt = screenToImage(e.clientX, e.clientY);
    const inImage = pt.x >= 0 && pt.y >= 0 && pt.x < imageWidth && pt.y < imageHeight;
    const hit = findHitLandmark(e.clientX, e.clientY, activeId);
    if (hit) {
      pendingHit = {
        id: hit.id,
        startX: e.clientX,
        startY: e.clientY,
        activeId,
        imgPt: { x: pt.x, y: pt.y },
        inImage,
      };
      return;
    }

    if (inImage) {
      if (activeId && onPlacePoint) {
        onPlacePoint(activeId, { x: pt.x, y: pt.y });
        draggingLandmarkId = activeId;
        pointerImg = clampToImage(pt);
        render();
      } else {
        panning = true;
        panStart = { x: e.clientX, y: e.clientY, panX, panY };
      }
    }
  }

  function handlePointerMove(e) {
    if (!imageWidth || !imageHeight) return;
    const pt = screenToImage(e.clientX, e.clientY);
    if (pendingHit) {
      const moved = Math.hypot(e.clientX - pendingHit.startX, e.clientY - pendingHit.startY);
      if (moved >= DRAG_THRESHOLD_CSS) {
        draggingLandmarkId = pendingHit.id;
        pendingHit = null;
        onSelectLandmark?.(draggingLandmarkId);
        const clamped = clampToImage(pt);
        pointerImg = clamped;
        onMoveLandmark?.(draggingLandmarkId, clamped);
        render();
      }
      return;
    }
    if (draggingLandmarkId) {
      const clamped = clampToImage(pt);
      pointerImg = clamped;
      onMoveLandmark?.(draggingLandmarkId, clamped);
      render();
      return;
    }
    if (panning && panStart) {
      const rect = canvas.getBoundingClientRect();
      const dpr = canvas.width / Math.max(1, rect.width);
      panX = panStart.panX + (e.clientX - panStart.x) * dpr;
      panY = panStart.panY + (e.clientY - panStart.y) * dpr;
      render();
      return;
    }
    if (onHover && pt.x >= 0 && pt.y >= 0 && pt.x < imageWidth && pt.y < imageHeight) {
      const ix = Math.round(pt.x);
      const iy = Math.round(pt.y);
      const intensity = rawGray ? rawGray[iy * imageWidth + ix] : null;
      onHover({ x: pt.x, y: pt.y, intensity });
    }
  }

  function handlePointerUp(e) {
    if (pendingHit) {
      const hitInfo = pendingHit;
      pendingHit = null;
      if (e.type !== 'pointercancel') {
        if (hitInfo.activeId && onPlacePoint && hitInfo.inImage) {
          const upPt = screenToImage(e.clientX, e.clientY);
          const upInImage = upPt.x >= 0 && upPt.y >= 0 && upPt.x < imageWidth && upPt.y < imageHeight;
          const targetPt = upInImage ? { x: upPt.x, y: upPt.y } : hitInfo.imgPt;
          onPlacePoint(hitInfo.activeId, targetPt);
        } else {
          onSelectLandmark?.(hitInfo.id);
        }
        render();
      }
    }
    if (draggingLandmarkId) {
      draggingLandmarkId = null;
      pointerImg = null;
      render();
    }
    panning = false;
    panStart = null;
    canvas.releasePointerCapture?.(e.pointerId);
  }

  function handleWheel(e) {
    if (!imageWidth || !imageHeight) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    zoom = Math.max(0.4, Math.min(12, zoom * factor));
    render();
  }

  function handleKeyDown(e) {
    const activeId = getActiveLandmarkId();
    if (!activeId || !onMoveLandmark) return;
    const lm = getLandmarks().find((item) => item.id === activeId);
    if (!lm) return;
    const step = e.shiftKey ? 5 : 1;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;
    e.preventDefault();
    onMoveLandmark(activeId, clampToImage({ x: lm.x + dx, y: lm.y + dy }));
    render();
  }

  canvas.addEventListener('pointerdown', handlePointerDown);
  canvas.addEventListener('pointermove', handlePointerMove);
  canvas.addEventListener('pointerup', handlePointerUp);
  canvas.addEventListener('pointercancel', handlePointerUp);
  canvas.addEventListener('wheel', handleWheel, { passive: false });
  canvas.addEventListener('keydown', handleKeyDown);

  const resizeObserver = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => render())
    : null;
  resizeObserver?.observe(canvas);

  return {
    setImage({ width, height, gray, rgba, min = 0, max = 255 }) {
      imageWidth = width;
      imageHeight = height;
      rawGray = gray || null;
      rawRgba = rgba || null;
      rawMin = min;
      rawMax = max;
      zoom = 1;
      panX = 0;
      panY = 0;
      windowCenter = 0.5;
      windowWidth = 1.0;
      invert = false;
      ensureOffscreen();
      render();
    },
    clear() {
      imageWidth = 0;
      imageHeight = 0;
      rawGray = null;
      rawRgba = null;
      imageBitmapCanvas = null;
      render();
    },
    setWindowLevel({ center = windowCenter, width = windowWidth, inverted = invert } = {}) {
      windowCenter = Math.max(0, Math.min(1, center));
      windowWidth = Math.max(0.05, Math.min(2, width));
      invert = Boolean(inverted);
      ensureOffscreen();
      render();
    },
    setZoom(nextZoom) {
      zoom = Math.max(0.4, Math.min(12, nextZoom));
      render();
    },
    resetView() {
      zoom = 1;
      panX = 0;
      panY = 0;
      render();
    },
    render,
    exportAnnotatedCanvas(snapshot = null) {
      if (!imageBitmapCanvas) return null;
      const out = document.createElement('canvas');
      out.width = imageWidth;
      out.height = imageHeight;
      const octx = out.getContext('2d');
      octx.drawImage(imageBitmapCanvas, 0, 0);
      drawOverlaysOn(octx, 0, 0, 1, 1, snapshot?.landmarks ?? null, snapshot?.overlays ?? null);
      return out;
    },
    destroy() {
      resizeObserver?.disconnect();
      canvas.removeEventListener('pointerdown', handlePointerDown);
      canvas.removeEventListener('pointermove', handlePointerMove);
      canvas.removeEventListener('pointerup', handlePointerUp);
      canvas.removeEventListener('pointercancel', handlePointerUp);
      canvas.removeEventListener('wheel', handleWheel);
      canvas.removeEventListener('keydown', handleKeyDown);
    },
  };
}
