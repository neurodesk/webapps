// Interactive 2D dual-radiograph superimposition Canvas viewer:
// - 4 visual overlay modes: Dual-color blend (T1 cyan / T2 amber + opacity),
//   Flicker (toggle T1/T2), Split wipe (horizontal wipe 0-100%), and
//   Vectors & Tracings (T1 dashed vs T2 solid + Pancherz OL/OLp + displacement arrows)
// - Pan & zoom (wheel, background drag, reset)
// - Interactive T1 or T2 landmark selection, click-to-place, drag with frozen transform &
//   offset magnification loupe, and keyboard arrow nudging (Shift = 5 px)
// - Frozen-snapshot full-resolution composite overlay PNG export via encodeRgbaToPng
import { encodeRgbaToPng, layoutLabels } from "@neurodesk/dental-core";
import {
  observeCanvasLifecycle,
  resolveThemeCanvasColors,
  syncCanvasDpr,
} from "@neurodesk/dental-core/mprViewer";
import { LANDMARK_IDS } from "./config.js";

const TRACING_SEGMENTS = [
  ["S", "N"],
  ["S", "Se"],
  ["PNS", "ANS"],
  ["ANS", "A"],
  ["U1a", "U1"],
  ["Po", "Go"],
  ["Go", "Me"],
  ["Me", "Pg"],
  ["Pg", "B"],
  ["L1a", "L1"],
  ["U6", "U1"],
];

function buildOffscreenBuffers(img) {
  const { width, height, gray, rgba, min = 0, max = 255 } = img;
  const span = max > min ? max - min : 1;

  const grayCanvas = document.createElement("canvas");
  grayCanvas.width = width;
  grayCanvas.height = height;
  const gCtx = grayCanvas.getContext("2d");
  const gData = gCtx.createImageData(width, height);

  const cyanCanvas = document.createElement("canvas");
  cyanCanvas.width = width;
  cyanCanvas.height = height;
  const cCtx = cyanCanvas.getContext("2d");
  const cData = cCtx.createImageData(width, height);

  const amberCanvas = document.createElement("canvas");
  amberCanvas.width = width;
  amberCanvas.height = height;
  const aCtx = amberCanvas.getContext("2d");
  const aData = aCtx.createImageData(width, height);

  const n = width * height;
  for (let i = 0; i < n; i++) {
    let v;
    if (rgba) {
      const o = i * 4;
      v = Math.round(0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2]);
    } else if (gray) {
      const t = Math.max(0, Math.min(1, (gray[i] - min) / span));
      v = Math.round(t * 255);
    } else {
      v = 0;
    }
    const o = i * 4;
    gData.data[o] = v;
    gData.data[o + 1] = v;
    gData.data[o + 2] = v;
    gData.data[o + 3] = 255;

    // T1 cyan tint: (0.12, 0.88, 1.0)
    cData.data[o] = Math.round(v * 0.12);
    cData.data[o + 1] = Math.round(v * 0.88);
    cData.data[o + 2] = v;
    cData.data[o + 3] = 255;

    // T2 amber tint: (1.0, 0.68, 0.15)
    aData.data[o] = v;
    aData.data[o + 1] = Math.round(v * 0.68);
    aData.data[o + 2] = Math.round(v * 0.15);
    aData.data[o + 3] = 255;
  }

  gCtx.putImageData(gData, 0, 0);
  cCtx.putImageData(cData, 0, 0);
  aCtx.putImageData(aData, 0, 0);

  return { width, height, grayCanvas, cyanCanvas, amberCanvas };
}

function drawTracings(ctx, landmarks, { strokeStyle, lineWidth, dashed = false }) {
  if (!landmarks) return;
  ctx.save();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (dashed) ctx.setLineDash([lineWidth * 3.2, lineWidth * 2.2]);
  for (const [aId, bId] of TRACING_SEGMENTS) {
    const a = landmarks[aId];
    const b = landmarks[bId];
    if (!a || !b) continue;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.restore();
}

function drawPancherzGrid(ctx, landmarksT1, width, height, lineWidth) {
  const s = landmarksT1?.S;
  const u6 = landmarksT1?.U6;
  const u1 = landmarksT1?.U1;
  if (!s || !u6 || !u1) return;
  const dx = u1.x - u6.x;
  const dy = u1.y - u6.y;
  const len = Math.hypot(dx, dy);
  if (len <= 1e-6) return;
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;
  const span = Math.hypot(width, height);

  ctx.save();
  ctx.strokeStyle = "rgba(180, 220, 255, 0.55)";
  ctx.lineWidth = lineWidth;
  ctx.setLineDash([lineWidth * 4, lineWidth * 3]);

  // Occlusal line OL through U6 and U1
  ctx.beginPath();
  ctx.moveTo(u6.x - ux * span * 0.45, u6.y - uy * span * 0.45);
  ctx.lineTo(u1.x + ux * span * 0.45, u1.y + uy * span * 0.45);
  ctx.stroke();

  // OLp perpendicular to OL through Sella
  ctx.beginPath();
  ctx.moveTo(s.x - px * span * 0.2, s.y - py * span * 0.2);
  ctx.lineTo(s.x + px * span * 0.75, s.y + py * span * 0.75);
  ctx.stroke();
  ctx.restore();
}

function drawDisplacementVectors(ctx, landmarksT1, registeredT2, lineWidth) {
  if (!landmarksT1 || !registeredT2) return;
  ctx.save();
  ctx.strokeStyle = "#fde047";
  ctx.fillStyle = "#fde047";
  ctx.lineWidth = lineWidth;
  ctx.lineCap = "round";

  for (const id of LANDMARK_IDS) {
    const a = landmarksT1[id];
    const b = registeredT2[id];
    if (!a || !b) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1.5) continue;

    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();

    const ux = dx / dist;
    const uy = dy / dist;
    const head = Math.min(Math.max(lineWidth * 3.5, 4), dist * 0.45);
    const wing = head * 0.55;
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - ux * head - uy * wing, b.y - uy * head + ux * wing);
    ctx.lineTo(b.x - ux * head + uy * wing, b.y - uy * head - ux * wing);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawLandmarkPoints(
  ctx,
  landmarks,
  { color, activeId, radius, fontPx, showLabels = true, labelQueue = null, obstacles = null },
) {
  if (!landmarks) return;
  ctx.save();
  for (const id of LANDMARK_IDS) {
    const pt = landmarks[id];
    if (!pt) continue;
    const isActive = id === activeId;
    const r = isActive ? radius * 1.45 : radius;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
    ctx.fillStyle = isActive ? "#ffffff" : color;
    ctx.fill();
    ctx.lineWidth = Math.max(1, radius * 0.35);
    ctx.strokeStyle = isActive ? color : "#0b0f14";
    ctx.stroke();

    if (obstacles) {
      const pad = r + Math.max(1, radius * 0.35);
      obstacles.push({ x: pt.x - pad, y: pt.y - pad, w: pad * 2, h: pad * 2 });
    }
    if (showLabels && labelQueue) {
      labelQueue.push({
        text: id,
        anchorX: pt.x,
        anchorY: pt.y,
        dotRadius: r,
        accent: isActive ? "#ffffff" : color,
        mode: "landmark",
        priority: isActive ? 0 : 1,
      });
    }
  }
  ctx.restore();
}

function flushLandmarkLabels(ctx, labelQueue, obstacles, { width, height, fontPx, invScale }) {
  if (!labelQueue.length) return;
  ctx.save();
  ctx.font = `600 ${fontPx}px Inter, system-ui, sans-serif`;
  const padX = 3 * invScale;
  const badgeH = Math.max(fontPx + 4 * invScale, 13 * invScale);
  const measured = labelQueue.map((item) => ({
    ...item,
    w: ctx.measureText(item.text).width + padX * 2,
    h: badgeH,
  }));
  const margin = 4 * invScale;
  const bounds = width > 0 && height > 0
    ? {
        x: margin,
        y: margin,
        w: Math.max(1, width - margin * 2),
        h: Math.max(1, height - margin * 2),
      }
    : null;
  const placed = layoutLabels(measured, {
    bounds,
    obstacles,
    dpr: invScale,
  });

  for (const item of placed) {
    if (!item.displaced || !item.leaderStart || !item.leaderEnd) continue;
    ctx.save();
    ctx.strokeStyle = item.accent;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = Math.max(0.9, 0.85 * invScale);
    ctx.beginPath();
    ctx.moveTo(item.leaderStart.x, item.leaderStart.y);
    ctx.lineTo(item.leaderEnd.x, item.leaderEnd.y);
    ctx.stroke();
    ctx.restore();
  }

  ctx.textBaseline = "middle";
  for (const item of placed) {
    ctx.fillStyle = "rgba(11, 15, 20, 0.82)";
    ctx.fillRect(item.x, item.y, item.w, item.h);
    ctx.fillStyle = item.accent;
    ctx.fillText(item.text, item.x + padX, item.y + item.h * 0.5);
  }
  ctx.restore();
}

export function createSuperimposeViewer(canvas, {
  getState,
  onSelectLandmark,
  onMoveLandmark,
  onPlaceLandmark,
  onHover,
  isBusy = () => false,
} = {}) {
  const ctx = canvas.getContext("2d");
  let t1Buf = null;
  let t2Buf = null;
  let t1Raw = null;
  let t2Raw = null;

  let zoom = 1;
  let panX = 0;
  let panY = 0;

  let dragging = null; // { id, timepoint, inverseFromT1Point }
  let pendingHit = null; // { id, timepoint, inverseFromT1Point, startX, startY }
  let panning = null; // { startX, startY, origPanX, origPanY, moved }
  let pointerImg = null;
  let isTouch = false;

  const HIT_RADIUS_CSS = 14;
  const DRAG_THRESHOLD_MOUSE_CSS = 3;
  const DRAG_THRESHOLD_TOUCH_CSS = 10;

  function dragThresholdForPointer(pointerType) {
    return pointerType === "touch" || pointerType === "pen"
      ? DRAG_THRESHOLD_TOUCH_CSS
      : DRAG_THRESHOLD_MOUSE_CSS;
  }

  function referenceSize() {
    if (t1Buf) return { width: t1Buf.width, height: t1Buf.height };
    if (t2Buf) return { width: t2Buf.width, height: t2Buf.height };
    return { width: 0, height: 0 };
  }

  function resizeCanvas() {
    const { dpr } = syncCanvasDpr(canvas, {
      minWidth: 1,
      minHeight: 1,
      fallbackWidth: 1,
      fallbackHeight: 1,
      maxDpr: 2,
    });
    return { w: canvas.width, h: canvas.height, dpr };
  }

  function getFitTransform(w, h) {
    const { width, height } = referenceSize();
    if (!width || !height) return { scale: 1, ox: 0, oy: 0 };
    const baseScale = Math.min((w - 16) / width, (h - 16) / height);
    const scale = Math.max(0.05, baseScale * zoom);
    const ox = 0.5 * (w - width * scale) + panX;
    const oy = 0.5 * (h - height * scale) + panY;
    return { scale, ox, oy };
  }

  function clientToBaseCoords(clientX, clientY) {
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
      scale,
    };
  }

  function activeDisplayLandmarks(state) {
    const tp = state.activeTimepoint;
    if (tp === "t1" && t1Buf) {
      return { timepoint: "t1", map: state.landmarksT1 };
    }
    if (tp === "t2" && t2Buf) {
      if (t1Buf && state.registration) {
        return { timepoint: "t2", map: state.registration.registeredT2Landmarks };
      }
      return { timepoint: "t2", map: state.landmarksT2 };
    }
    if (t1Buf) return { timepoint: "t1", map: state.landmarksT1 };
    if (t2Buf) return { timepoint: "t2", map: state.landmarksT2 };
    return { timepoint: tp, map: null };
  }

  function findHitLandmark(clientX, clientY, state) {
    const { sx, sy, dpr, scale } = clientToBaseCoords(clientX, clientY);
    const { ox, oy } = getFitTransform(canvas.width, canvas.height);
    const { timepoint, map } = activeDisplayLandmarks(state);
    if (!map) return null;

    const maxDist = HIT_RADIUS_CSS * dpr;
    let bestId = null;
    let bestDist = maxDist;
    for (const id of LANDMARK_IDS) {
      const pt = map[id];
      if (!pt) continue;
      const px = ox + pt.x * scale;
      const py = oy + pt.y * scale;
      const d = Math.hypot(px - sx, py - sy);
      if (d <= bestDist) {
        bestDist = d;
        bestId = id;
      }
    }
    return bestId ? { id: bestId, timepoint } : null;
  }

  function clampPointForTimepoint(pt, timepoint) {
    const buf = timepoint === "t2" ? t2Buf : t1Buf;
    if (!buf) return pt;
    return {
      x: Math.max(0, Math.min(buf.width - 1, pt.x)),
      y: Math.max(0, Math.min(buf.height - 1, pt.y)),
    };
  }

  function mapBaseToTimepoint(basePt, timepoint, inverseFn) {
    if (timepoint === "t2" && t1Buf && inverseFn) {
      return clampPointForTimepoint(inverseFn(basePt), "t2");
    }
    return clampPointForTimepoint(basePt, timepoint);
  }

  function drawRegisteredT2(targetCtx, buf, matrix) {
    targetCtx.save();
    targetCtx.transform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
    targetCtx.drawImage(buf, 0, 0);
    targetCtx.restore();
  }

  function renderScene(targetCtx, width, height, state, { exportMode = false, scaleHint = 1 } = {}) {
    const reg = state.registration;
    const invScale = exportMode ? 1 : 1 / Math.max(0.25, scaleHint);
    const lw = Math.max(1.1, 1.5 * invScale);
    const r = Math.max(2.6, 4.2 * invScale);
    const fontPx = Math.max(9, Math.round(11 * invScale));

    if (t1Buf && t2Buf && reg) {
      const mode = exportMode ? "export" : state.mode;
      if (mode === "blend" || mode === "export") {
        const opacity = exportMode ? 0.5 : state.blendOpacity;
        targetCtx.save();
        // Keep additive cyan+amber blend on a dark radiograph backdrop even in light theme.
        targetCtx.fillStyle = "#0b0f14";
        targetCtx.fillRect(0, 0, width, height);
        targetCtx.globalAlpha = Math.max(0.15, 1 - opacity * 0.45);
        targetCtx.drawImage(t1Buf.cyanCanvas, 0, 0);
        targetCtx.globalCompositeOperation = "lighter";
        targetCtx.globalAlpha = Math.max(0.05, Math.min(1, opacity));
        drawRegisteredT2(targetCtx, t2Buf.amberCanvas, reg.canvasMatrix);
        targetCtx.restore();

        drawPancherzGrid(targetCtx, state.landmarksT1, width, height, lw * 0.75);
        drawTracings(targetCtx, state.landmarksT1, {
          strokeStyle: "rgba(34, 211, 238, 0.85)",
          lineWidth: lw,
          dashed: true,
        });
        drawTracings(targetCtx, reg.registeredT2Landmarks, {
          strokeStyle: "rgba(251, 191, 36, 0.9)",
          lineWidth: lw,
          dashed: false,
        });
        drawDisplacementVectors(targetCtx, state.landmarksT1, reg.registeredT2Landmarks, lw * 1.15);
      } else if (mode === "flicker") {
        if (state.flickerTarget === "t2") {
          drawRegisteredT2(targetCtx, t2Buf.grayCanvas, reg.canvasMatrix);
          drawTracings(targetCtx, reg.registeredT2Landmarks, {
            strokeStyle: "rgba(251, 191, 36, 0.9)",
            lineWidth: lw,
            dashed: false,
          });
        } else {
          targetCtx.drawImage(t1Buf.grayCanvas, 0, 0);
          drawTracings(targetCtx, state.landmarksT1, {
            strokeStyle: "rgba(34, 211, 238, 0.9)",
            lineWidth: lw,
            dashed: true,
          });
        }
      } else if (mode === "wipe") {
        const splitX = width * state.wipePosition;
        // Left: T1
        targetCtx.save();
        targetCtx.beginPath();
        targetCtx.rect(0, 0, splitX, height);
        targetCtx.clip();
        targetCtx.drawImage(t1Buf.grayCanvas, 0, 0);
        drawTracings(targetCtx, state.landmarksT1, {
          strokeStyle: "rgba(34, 211, 238, 0.9)",
          lineWidth: lw,
          dashed: true,
        });
        targetCtx.restore();

        // Right: Registered T2
        targetCtx.save();
        targetCtx.beginPath();
        targetCtx.rect(splitX, 0, width - splitX, height);
        targetCtx.clip();
        drawRegisteredT2(targetCtx, t2Buf.grayCanvas, reg.canvasMatrix);
        drawTracings(targetCtx, reg.registeredT2Landmarks, {
          strokeStyle: "rgba(251, 191, 36, 0.9)",
          lineWidth: lw,
          dashed: false,
        });
        targetCtx.restore();

        // Split divider line
        targetCtx.save();
        targetCtx.strokeStyle = "#fde047";
        targetCtx.lineWidth = lw * 1.3;
        targetCtx.beginPath();
        targetCtx.moveTo(splitX, 0);
        targetCtx.lineTo(splitX, height);
        targetCtx.stroke();
        targetCtx.restore();
      } else if (mode === "vectors") {
        targetCtx.save();
        targetCtx.globalAlpha = 0.45;
        targetCtx.drawImage(t1Buf.grayCanvas, 0, 0);
        targetCtx.restore();
        drawPancherzGrid(targetCtx, state.landmarksT1, width, height, lw * 0.9);
        drawTracings(targetCtx, state.landmarksT1, {
          strokeStyle: "#22d3ee",
          lineWidth: lw * 1.15,
          dashed: true,
        });
        drawTracings(targetCtx, reg.registeredT2Landmarks, {
          strokeStyle: "#fbbf24",
          lineWidth: lw * 1.25,
          dashed: false,
        });
        drawDisplacementVectors(targetCtx, state.landmarksT1, reg.registeredT2Landmarks, lw * 1.35);
      }

      // Draw landmarks with unified collision-free label placement
      const labelQueue = [];
      const obstacles = [];
      const showT1 = exportMode || state.mode !== "flicker" || state.flickerTarget === "t1";
      const showT2 = exportMode || state.mode !== "flicker" || state.flickerTarget === "t2";
      if (showT1) {
        drawLandmarkPoints(targetCtx, state.landmarksT1, {
          color: "#22d3ee",
          activeId: !exportMode && state.activeTimepoint === "t1" ? state.activeLandmarkId : null,
          radius: r,
          fontPx,
          showLabels: exportMode || state.activeTimepoint === "t1" || state.mode === "vectors",
          labelQueue,
          obstacles,
        });
      }
      if (showT2) {
        drawLandmarkPoints(targetCtx, reg.registeredT2Landmarks, {
          color: "#fbbf24",
          activeId: !exportMode && state.activeTimepoint === "t2" ? state.activeLandmarkId : null,
          radius: r,
          fontPx,
          showLabels: !exportMode && state.activeTimepoint === "t2",
          labelQueue,
          obstacles,
        });
      }
      flushLandmarkLabels(targetCtx, labelQueue, obstacles, { width, height, fontPx, invScale });
    } else if (t1Buf) {
      const labelQueue = [];
      const obstacles = [];
      targetCtx.drawImage(t1Buf.grayCanvas, 0, 0);
      drawTracings(targetCtx, state.landmarksT1, {
        strokeStyle: "rgba(34, 211, 238, 0.9)",
        lineWidth: lw,
        dashed: true,
      });
      drawLandmarkPoints(targetCtx, state.landmarksT1, {
        color: "#22d3ee",
        activeId: state.activeLandmarkId,
        radius: r,
        fontPx,
        showLabels: true,
        labelQueue,
        obstacles,
      });
      flushLandmarkLabels(targetCtx, labelQueue, obstacles, { width, height, fontPx, invScale });
    } else if (t2Buf) {
      const labelQueue = [];
      const obstacles = [];
      targetCtx.drawImage(t2Buf.grayCanvas, 0, 0);
      drawTracings(targetCtx, state.landmarksT2, {
        strokeStyle: "rgba(251, 191, 36, 0.9)",
        lineWidth: lw,
        dashed: false,
      });
      drawLandmarkPoints(targetCtx, state.landmarksT2, {
        color: "#fbbf24",
        activeId: state.activeLandmarkId,
        radius: r,
        fontPx,
        showLabels: true,
        labelQueue,
        obstacles,
      });
      flushLandmarkLabels(targetCtx, labelQueue, obstacles, { width, height, fontPx, invScale });
    }
  }

  function render() {
    const { w, h, dpr } = resizeCanvas();
    const palette = resolveThemeCanvasColors(canvas);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);

    const { width, height } = referenceSize();
    if (!width || !height) {
      ctx.restore();
      return;
    }
    const state = getState();
    const { scale, ox, oy } = getFitTransform(w, h);
    ctx.translate(ox, oy);
    ctx.scale(scale, scale);
    renderScene(ctx, width, height, state, { exportMode: false, scaleHint: scale });
    ctx.restore();

    // Mode badge in upper-left corner
    if (t1Buf && t2Buf && state.registration) {
      const badge =
        state.mode === "flicker"
          ? `Flicker: ${state.flickerTarget === "t2" ? "Follow-up T2 (amber)" : "Baseline T1 (cyan)"}`
          : state.mode === "wipe"
            ? `Split wipe (${Math.round(state.wipePosition * 100)}% T1 | T2)`
            : state.mode === "vectors"
              ? "Vectors & tracings (T1 dashed cyan → T2 solid amber)"
              : `Dual-color blend (T1 cyan · T2 amber ${Math.round(state.blendOpacity * 100)}%)`;
      ctx.save();
      ctx.font = `600 ${Math.round(12 * dpr)}px Inter, system-ui, sans-serif`;
      const padX = 10 * dpr;
      const metrics = ctx.measureText(badge);
      const boxW = metrics.width + padX * 2;
      const boxH = 24 * dpr;
      ctx.fillStyle = palette.surface;
      ctx.globalAlpha = 0.86;
      ctx.fillRect(10 * dpr, 10 * dpr, boxW, boxH);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = Math.max(1, dpr);
      ctx.strokeRect(10 * dpr + 0.5, 10 * dpr + 0.5, boxW - 1, boxH - 1);
      ctx.fillStyle = palette.fg;
      ctx.textBaseline = "middle";
      ctx.fillText(badge, 10 * dpr + padX, 10 * dpr + boxH * 0.5);
      ctx.restore();
    }

    // Offset magnification loupe during landmark drag
    if (dragging && pointerImg) {
      const loupeR = 54 * dpr;
      const offsetY = isTouch ? -92 * dpr : -78 * dpr;
      let cx = pointerImg.sx;
      let cy = pointerImg.sy + offsetY;
      if (cy - loupeR < 8 * dpr) cy = pointerImg.sy + 86 * dpr;
      cx = Math.max(loupeR + 8 * dpr, Math.min(w - loupeR - 8 * dpr, cx));
      cy = Math.max(loupeR + 8 * dpr, Math.min(h - loupeR - 8 * dpr, cy));

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, loupeR, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = palette.bg;
      ctx.fillRect(cx - loupeR, cy - loupeR, loupeR * 2, loupeR * 2);
      const loupeScale = scale * 2.5;
      ctx.translate(cx - pointerImg.x * loupeScale, cy - pointerImg.y * loupeScale);
      ctx.scale(loupeScale, loupeScale);
      renderScene(ctx, width, height, state, { exportMode: false, scaleHint: loupeScale });
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, loupeR, 0, Math.PI * 2);
      ctx.strokeStyle = palette.warn;
      ctx.lineWidth = 2 * dpr;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 10 * dpr, cy);
      ctx.lineTo(cx + 10 * dpr, cy);
      ctx.moveTo(cx, cy - 10 * dpr);
      ctx.lineTo(cx, cy + 10 * dpr);
      ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.lineWidth = 1.2 * dpr;
      ctx.stroke();
      ctx.restore();
    }
  }

  function exportOverlayPngBytes(snapshot) {
    const bufT1 = snapshot.t1Image ? buildOffscreenBuffers(snapshot.t1Image) : t1Buf;
    const bufT2 = snapshot.t2Image ? buildOffscreenBuffers(snapshot.t2Image) : t2Buf;
    if (!bufT1 || !bufT2 || !snapshot.registration) return new Uint8Array();
    const outCanvas = document.createElement("canvas");
    outCanvas.width = bufT1.width;
    outCanvas.height = bufT1.height;
    const outCtx = outCanvas.getContext("2d");
    outCtx.fillStyle = "#0b0f14";
    outCtx.fillRect(0, 0, bufT1.width, bufT1.height);

    const prevT1 = t1Buf;
    const prevT2 = t2Buf;
    t1Buf = bufT1;
    t2Buf = bufT2;
    try {
      renderScene(outCtx, bufT1.width, bufT1.height, {
        mode: "export",
        blendOpacity: 0.5,
        wipePosition: 0.5,
        flickerTarget: "t1",
        landmarksT1: snapshot.landmarksT1,
        landmarksT2: snapshot.landmarksT2,
        registration: snapshot.registration,
        activeTimepoint: "t1",
        activeLandmarkId: null,
      }, { exportMode: true, scaleHint: 1 });
    } finally {
      t1Buf = prevT1;
      t2Buf = prevT2;
    }
    const imgData = outCtx.getImageData(0, 0, outCanvas.width, outCanvas.height);
    return encodeRgbaToPng(imgData.data, outCanvas.width, outCanvas.height);
  }

  // Pointer & keyboard event handlers
  function onPointerDown(event) {
    if (isBusy()) return;
    if (!t1Buf && !t2Buf) return;
    isTouch = event.pointerType === "touch";
    canvas.focus({ preventScroll: true });
    const state = getState();
    const pos = clientToBaseCoords(event.clientX, event.clientY);
    pointerImg = pos;

    if (event.button === 0 && !event.altKey) {
      const hit = findHitLandmark(event.clientX, event.clientY, state);
      if (hit) {
        canvas.setPointerCapture?.(event.pointerId);
        pendingHit = {
          id: hit.id,
          timepoint: hit.timepoint,
          inverseFromT1Point: state.registration?.inverseFromT1Point ?? null,
          startX: event.clientX,
          startY: event.clientY,
          pointerType: event.pointerType || "mouse",
          basePt: pos,
        };
        return;
      }
    }

    canvas.setPointerCapture?.(event.pointerId);
    panning = {
      startX: event.clientX,
      startY: event.clientY,
      pointerType: event.pointerType || "mouse",
      basePt: pos,
      origPanX: panX,
      origPanY: panY,
      moved: false,
    };
  }

  function onPointerMove(event) {
    if (!t1Buf && !t2Buf) return;
    const pos = clientToBaseCoords(event.clientX, event.clientY);
    pointerImg = pos;

    if (pendingHit) {
      const moved = Math.hypot(event.clientX - pendingHit.startX, event.clientY - pendingHit.startY);
      if (moved >= dragThresholdForPointer(pendingHit.pointerType)) {
        dragging = {
          id: pendingHit.id,
          timepoint: pendingHit.timepoint,
          inverseFromT1Point: pendingHit.inverseFromT1Point,
        };
        pendingHit = null;
        onSelectLandmark?.(dragging.id, dragging.timepoint);
        const mapped = mapBaseToTimepoint(pos, dragging.timepoint, dragging.inverseFromT1Point);
        onMoveLandmark?.(dragging.id, dragging.timepoint, mapped);
        render();
      }
      return;
    }

    if (dragging) {
      const mapped = mapBaseToTimepoint(pos, dragging.timepoint, dragging.inverseFromT1Point);
      onMoveLandmark?.(dragging.id, dragging.timepoint, mapped);
      render();
      return;
    }

    if (panning) {
      const dx = event.clientX - panning.startX;
      const dy = event.clientY - panning.startY;
      if (Math.hypot(dx, dy) >= dragThresholdForPointer(panning.pointerType)) panning.moved = true;
      if (panning.moved) {
        const rect = canvas.getBoundingClientRect();
        const dpr = canvas.width / Math.max(1, rect.width);
        panX = panning.origPanX + dx * dpr;
        panY = panning.origPanY + dy * dpr;
        render();
      }
      return;
    }

    onHover?.(pos);
  }

  function onPointerUp(event) {
    if (pendingHit) {
      const hitInfo = pendingHit;
      pendingHit = null;
      canvas.releasePointerCapture?.(event.pointerId);
      if (event.type !== "pointercancel" && !isBusy()) {
        const state = getState();
        const tp =
          state.activeTimepoint === "t2" && t2Buf
            ? "t2"
            : t1Buf
              ? "t1"
              : "t2";
        if (state.activeLandmarkId && onPlaceLandmark) {
          const mapped = mapBaseToTimepoint(
            hitInfo.basePt,
            tp,
            state.registration?.inverseFromT1Point ?? null,
          );
          onPlaceLandmark(state.activeLandmarkId, tp, mapped);
        } else {
          onSelectLandmark?.(hitInfo.id, hitInfo.timepoint);
        }
        render();
      }
      return;
    }
    if (dragging) {
      dragging = null;
      canvas.releasePointerCapture?.(event.pointerId);
      render();
      return;
    }
    if (panning) {
      const panInfo = panning;
      const wasClick = !panInfo.moved && event.button === 0 && !event.altKey;
      panning = null;
      canvas.releasePointerCapture?.(event.pointerId);
      if (wasClick && !isBusy()) {
        const state = getState();
        const tp =
          state.activeTimepoint === "t2" && t2Buf
            ? "t2"
            : t1Buf
              ? "t1"
              : "t2";
        const mapped = mapBaseToTimepoint(
          panInfo.basePt,
          tp,
          state.registration?.inverseFromT1Point ?? null,
        );
        onPlaceLandmark?.(state.activeLandmarkId, tp, mapped);
        render();
      }
    }
  }

  function onWheel(event) {
    if (!t1Buf && !t2Buf) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoom = Math.max(0.25, Math.min(12, zoom * factor));
    render();
  }

  function onKeyDown(event) {
    if (isBusy()) return;
    if (!t1Buf && !t2Buf) return;
    const step = event.shiftKey ? 5 : 1;
    let dx = 0;
    let dy = 0;
    if (event.key === "ArrowLeft") dx = -step;
    else if (event.key === "ArrowRight") dx = step;
    else if (event.key === "ArrowUp") dy = -step;
    else if (event.key === "ArrowDown") dy = step;
    else return;

    event.preventDefault();
    const state = getState();
    const tp = state.activeTimepoint === "t2" && t2Buf ? "t2" : t1Buf ? "t1" : "t2";
    const map = tp === "t2" ? state.landmarksT2 : state.landmarksT1;
    const cur = map?.[state.activeLandmarkId];
    if (!cur) return;
    const next = clampPointForTimepoint({ x: cur.x + dx, y: cur.y + dy }, tp);
    onMoveLandmark?.(state.activeLandmarkId, tp, next);
    render();
  }

  const stopObserving = observeCanvasLifecycle(canvas, () => render());
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("keydown", onKeyDown);

  return {
    setT1Image(img) {
      t1Raw = img || null;
      t1Buf = img ? buildOffscreenBuffers(img) : null;
      render();
    },
    setT2Image(img) {
      t2Raw = img || null;
      t2Buf = img ? buildOffscreenBuffers(img) : null;
      render();
    },
    resetView() {
      zoom = 1;
      panX = 0;
      panY = 0;
      render();
    },
    getRawImages() {
      return { t1: t1Raw, t2: t2Raw };
    },
    exportOverlayPngBytes,
    render,
    destroy() {
      stopObserving();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("keydown", onKeyDown);
    },
  };
}
