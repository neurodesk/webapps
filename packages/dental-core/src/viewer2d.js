// Interactive 2D dental radiograph <canvas> viewer:
// - Pan & zoom (wheel, drag, reset)
// - Window/level brightness & contrast adjustment
// - Draggable landmarks, click-to-place active landmark, keyboard arrow nudging
// - Touch-friendly offset magnification loupe during landmark drag
// - Vector overlay rendering (segments, polylines, circles, polygons, angles, labels)
// - Snapshot-consistent annotated PNG export at full image resolution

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
  let panning = false;
  let panStart = null;
  let pointerImg = null;
  let isTouchPointer = false;

  const HIT_RADIUS_CSS = 14;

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

  function findHitLandmark(clientX, clientY) {
    const { sx, sy, dpr } = screenToImage(clientX, clientY);
    const { scale, ox, oy } = getFitTransform(canvas.width, canvas.height);
    const threshold = HIT_RADIUS_CSS * dpr;
    let best = null;
    let bestDist = threshold;
    for (const lm of getLandmarks()) {
      if (!Number.isFinite(lm.x) || !Number.isFinite(lm.y)) continue;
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

    for (const ov of overlaysToDraw) {
      targetCtx.save();
      targetCtx.strokeStyle = ov.color || '#22c55e';
      targetCtx.fillStyle = ov.fill || ov.color || '#22c55e';
      targetCtx.lineWidth = (ov.width || 1.75) * dpr;
      if (ov.dash) targetCtx.setLineDash(ov.dash.map((v) => v * dpr));

      if (ov.type === 'segment' && ov.a && ov.b) {
        targetCtx.beginPath();
        targetCtx.moveTo(toX(ov.a.x), toY(ov.a.y));
        targetCtx.lineTo(toX(ov.b.x), toY(ov.b.y));
        targetCtx.stroke();
        if (ov.label) {
          const mx = toX(0.5 * (ov.a.x + ov.b.x));
          const my = toY(0.5 * (ov.a.y + ov.b.y)) - 6 * dpr;
          drawLabelBadge(targetCtx, ov.label, mx, my, dpr, ov.color || '#22c55e');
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
        drawLabelBadge(targetCtx, ov.text, toX(ov.point.x), toY(ov.point.y), dpr, ov.color || '#f8fafc');
      }
      targetCtx.restore();
    }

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

      if (lm.label) {
        drawLabelBadge(targetCtx, lm.label, x + 8 * dpr, y - 8 * dpr, dpr, lm.color || '#e2e8f0');
      }
      targetCtx.restore();
    }
  }

  function drawLabelBadge(targetCtx, text, x, y, dpr, accent) {
    targetCtx.save();
    targetCtx.font = `600 ${Math.round(11 * dpr)}px Inter, system-ui, sans-serif`;
    const metrics = targetCtx.measureText(text);
    const padX = 4 * dpr;
    const h = 15 * dpr;
    const w = metrics.width + padX * 2;
    targetCtx.fillStyle = 'rgba(15, 23, 42, 0.82)';
    targetCtx.fillRect(x, y - h + 3 * dpr, w, h);
    targetCtx.fillStyle = accent || '#f8fafc';
    targetCtx.fillText(text, x + padX, y);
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

    const hit = findHitLandmark(e.clientX, e.clientY);
    if (hit && e.button !== 1 && !e.altKey) {
      draggingLandmarkId = hit.id;
      onSelectLandmark?.(hit.id);
      pointerImg = clampToImage(screenToImage(e.clientX, e.clientY));
      render();
      return;
    }

    if (e.button === 1 || e.altKey || e.shiftKey) {
      panning = true;
      panStart = { x: e.clientX, y: e.clientY, panX, panY };
      return;
    }

    const pt = screenToImage(e.clientX, e.clientY);
    if (pt.x >= 0 && pt.y >= 0 && pt.x < imageWidth && pt.y < imageHeight) {
      const activeId = getActiveLandmarkId();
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
