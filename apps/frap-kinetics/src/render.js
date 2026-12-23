// High-DPI Canvas renderers (Recovery curve + residuals, Movie frame + ROI overlays)
// and semantic HTML Metrics report for FRAP Kinetics.

// 256-entry Inferno-inspired perceptual LUT for fluorescence intensity display
function buildInfernoLut() {
  const stops = [
    [0.0, 4, 4, 16],
    [0.2, 54, 16, 108],
    [0.45, 148, 38, 103],
    [0.7, 221, 81, 58],
    [0.88, 251, 164, 10],
    [1.0, 252, 255, 164],
  ];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s = 0;
    while (s < stops.length - 2 && t > stops[s + 1][0]) s++;
    const a = stops[s];
    const b = stops[s + 1];
    const f = (t - a[0]) / Math.max(b[0] - a[0], 1e-9);
    lut[i * 3] = Math.round(a[1] + f * (b[1] - a[1]));
    lut[i * 3 + 1] = Math.round(a[2] + f * (b[2] - a[2]));
    lut[i * 3 + 2] = Math.round(a[3] + f * (b[3] - a[3]));
  }
  return lut;
}

const INFERNO_LUT = buildInfernoLut();

function themeColors() {
  const cs = getComputedStyle(document.documentElement);
  const get = (prop, fallback) => cs.getPropertyValue(prop).trim() || fallback;
  const isLight = document.documentElement.getAttribute("data-neurodesk-theme") === "light";
  return {
    bg: get("--nd-color-bg", isLight ? "#ffffff" : "#0b0d10"),
    surface: get("--nd-color-surface", isLight ? "#f4f5f7" : "#151921"),
    text: get("--nd-color-text", isLight ? "#18181b" : "#f4f4f5"),
    muted: get("--nd-color-text-muted", isLight ? "#52525b" : "#a1a1aa"),
    grid: isLight ? "rgba(0,0,0,0.09)" : "rgba(255,255,255,0.10)",
    axis: isLight ? "rgba(0,0,0,0.35)" : "rgba(255,255,255,0.32)",
    dataPoint: isLight ? "#1f6feb" : "#60a5fa",
    selectedFit: isLight ? "#15803d" : "#22c55e",
    alt1: "#f59e0b",
    alt2: isLight ? "#9333ea" : "#c084fc",
    soumpAlt: isLight ? "#0284c7" : "#38bdf8",
    bleachLine: "#ef4444",
    isLight,
  };
}

function setupCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(320, Math.round(rect.width || 640));
  const h = Math.max(260, Math.round(rect.height || 420));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

export function niceTicks(minVal, maxVal, targetCount = 5) {
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return [];
  const magnitude = Math.max(Math.abs(minVal), Math.abs(maxVal), 1);
  if (!(maxVal > minVal) || maxVal - minVal <= magnitude * 1e-9) return [minVal];
  const count = Math.max(1, Math.min(20, Math.round(targetCount) || 5));
  const rawStep = (maxVal - minVal) / count;
  if (!(rawStep > 0) || !Number.isFinite(rawStep)) return [minVal];
  const pow10 = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / pow10;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * pow10;
  if (!(step > 0) || !Number.isFinite(step)) return [minVal];
  const start = Math.ceil(minVal / step) * step;
  const limit = maxVal + 1e-9 * step;
  const maxSteps = Math.min(19, Math.max(0, Math.floor((limit - start) / step)));
  const out = [];
  for (let k = 0; k <= maxSteps; k++) {
    const next = start + k * step;
    if (!Number.isFinite(next) || next > limit) break;
    if (out.length > 0 && next <= out[out.length - 1]) break;
    out.push(next);
  }
  return out.length > 0 ? out : [minVal];
}

/**
 * Maps a pointer click in CSS viewport coordinates onto a rendered movie pixel,
 * accounting for logical canvas clamping when CSS dimensions are smaller than minimum logical size.
 */
export function mapCanvasClickToMoviePixel({ clientX, clientY, rect, movieRect }) {
  if (!rect || !movieRect || !(rect.width > 0) || !(rect.height > 0) || !(movieRect.scale > 0)) {
    return null;
  }
  const logicalW = movieRect.logicalW ?? rect.width;
  const logicalH = movieRect.logicalH ?? rect.height;
  const canvasX = ((clientX - rect.left) / rect.width) * logicalW;
  const canvasY = ((clientY - rect.top) / rect.height) * logicalH;
  const px = (canvasX - movieRect.dx) / movieRect.scale - 0.5;
  const py = (canvasY - movieRect.dy) / movieRect.scale - 0.5;
  if (px < 0 || py < 0 || px >= movieRect.iw || py >= movieRect.ih) return null;
  const ix = Math.min(movieRect.iw - 1, Math.max(0, Math.round(px)));
  const iy = Math.min(movieRect.ih - 1, Math.max(0, Math.round(py)));
  return { px, py, ix, iy };
}

function fmtNum(v, digits = 3) {
  if (v == null || !Number.isFinite(v)) return "—";
  if (Math.abs(v) >= 1000 || (Math.abs(v) > 0 && Math.abs(v) < 0.001)) return v.toExponential(2);
  return Number(v.toFixed(digits)).toString();
}

/**
 * Render the normalized FRAP recovery curve, overlaid model fits, half-time marker,
 * and synchronized bottom residuals strip.
 */
export function renderRecoveryView(canvas, analysis) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pal = themeColors();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const c = analysis.curves;
  const times = c.timeSec;
  const ys = c.normalized;
  const n = times.length;
  if (n < 2) return;

  const compact = w < 540;
  const padL = compact ? 52 : 62;
  const padR = compact ? 14 : 24;
  const padT = compact ? 46 : 34;
  const padB = 42;
  const gap = 22;
  const resH = Math.max(62, Math.round((h - padT - padB - gap) * 0.24));
  const mainH = Math.max(120, h - padT - padB - gap - resH);
  const plotW = Math.max(120, w - padL - padR);

  const tMin = times[0];
  const tMax = times[n - 1];
  let yMin = Infinity;
  let yMax = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = ys[i];
    if (!Number.isFinite(v)) continue;
    if (v < yMin) yMin = v;
    if (v > yMax) yMax = v;
  }
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) return;
  const ySpan = Math.max(yMax - yMin, Math.max(Math.abs(yMin), Math.abs(yMax)) * 1e-6, 0.2);
  yMin = Math.min(0, yMin - 0.08 * ySpan);
  yMax = Math.max(1.05, yMax + 0.1 * ySpan);

  const tSpan = Math.max(tMax - tMin, Math.max(Math.abs(tMin), Math.abs(tMax)) * 1e-9, 1e-9);
  const yRange = Math.max(yMax - yMin, Math.max(Math.abs(yMin), Math.abs(yMax)) * 1e-9, 1e-9);
  const xOf = (t) => padL + ((t - tMin) / tSpan) * plotW;
  const yOf = (y) => padT + (1 - (y - yMin) / yRange) * mainH;

  // Grid & axes (main plot)
  ctx.strokeStyle = pal.grid;
  ctx.lineWidth = 1;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.fillStyle = pal.muted;

  for (const yt of niceTicks(yMin, yMax, 5)) {
    const py = yOf(yt);
    ctx.beginPath();
    ctx.moveTo(padL, py);
    ctx.lineTo(padL + plotW, py);
    ctx.stroke();
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(yt.toFixed(2), padL - 8, py);
  }
  const xTicks = niceTicks(tMin, tMax, 6);
  for (const xt of xTicks) {
    const px = xOf(xt);
    ctx.beginPath();
    ctx.moveTo(px, padT);
    ctx.lineTo(px, padT + mainH);
    ctx.stroke();
  }

  // Bleach vertical dashed line
  const bx = xOf(analysis.bleachTimeSec);
  ctx.save();
  ctx.strokeStyle = pal.bleachLine;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(bx, padT);
  ctx.lineTo(bx, padT + mainH);
  ctx.stroke();
  ctx.restore();

  // Raw normalized points
  ctx.fillStyle = pal.dataPoint;
  for (let i = 0; i < n; i++) {
    ctx.beginPath();
    ctx.arc(xOf(times[i]), yOf(ys[i]), n > 200 ? 2.1 : 3.0, 0, 2 * Math.PI);
    ctx.fill();
  }

  // Overlaid fits
  const series = [
    { id: "single_exp", arr: c.fitSingleExp, label: "1-exp", color: pal.alt1 },
    { id: "double_exp", arr: c.fitDoubleExp, label: "2-exp", color: pal.alt2 },
    { id: "soumpasis", arr: c.fitSoumpasis, label: "Soumpasis", color: pal.soumpAlt },
  ];
  // Draw non-selected dashed first, selected solid last
  series.sort((a, b) => (a.id === analysis.selectedModel ? 1 : b.id === analysis.selectedModel ? -1 : 0));
  for (const s of series) {
    if (!s.arr) continue;
    const isSel = s.id === analysis.selectedModel;
    ctx.save();
    ctx.strokeStyle = isSel ? pal.selectedFit : s.color;
    ctx.lineWidth = isSel ? 2.5 : 1.5;
    if (!isSel) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    let started = false;
    for (let i = analysis.bleachFrame; i < n; i++) {
      const v = s.arr[i];
      if (v == null || !Number.isFinite(v)) continue;
      const px = xOf(times[i]);
      const py = yOf(v);
      if (!started) {
        ctx.moveTo(px, py);
        started = true;
      } else {
        ctx.lineTo(px, py);
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  // Half-time marker for selected model
  const active = analysis.selectedModel !== "none" ? analysis.models[analysis.selectedModel] : null;
  if (active?.halfTimeSec != null) {
    const tHalfAbs = analysis.bleachTimeSec - analysis.bleachDelaySec + active.halfTimeSec;
    if (tHalfAbs >= tMin && tHalfAbs <= tMax) {
      const px = xOf(tHalfAbs);
      ctx.save();
      ctx.strokeStyle = pal.selectedFit;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(px, padT);
      ctx.lineTo(px, padT + mainH);
      ctx.stroke();
      ctx.fillStyle = pal.selectedFit;
      ctx.textAlign = px > padL + plotW - 80 ? "right" : "left";
      ctx.textBaseline = "top";
      ctx.fillText(`t½ = ${fmtNum(active.halfTimeSec, 2)} s`, px + (px > padL + plotW - 80 ? -5 : 5), padT + 4);
      ctx.restore();
    }
  }

  // Axes frame
  ctx.strokeStyle = pal.axis;
  ctx.lineWidth = 1;
  ctx.strokeRect(padL, padT, plotW, mainH);

  // Title & legend (two rows on narrow phone viewports so labels never collide)
  ctx.fillStyle = pal.text;
  ctx.font = compact ? "600 11px Inter, system-ui, sans-serif" : "600 12px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  const normLbl =
    analysis.normalization.effectiveMode === "double"
      ? compact ? "Double norm" : "Double-normalized (Phair 2004)"
      : analysis.normalization.effectiveMode === "fullscale"
        ? compact ? "Full-scale" : "Full-scale normalized (0–1)"
        : "Single-normalized";
  const selLbl = active ? `${active.label} (R²=${active.r2.toFixed(4)})` : "No identifiable fit";
  ctx.fillText(`${normLbl} · ${selLbl}`, padL, 10);

  let lx = padL + plotW;
  const ly = compact ? 26 : 11;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "right";
  for (const s of [...series].reverse()) {
    const isSel = s.id === analysis.selectedModel;
    const tag = isSel ? `${s.label} ★` : s.label;
    ctx.fillStyle = isSel ? pal.selectedFit : s.color;
    ctx.fillText(tag, lx, ly);
    lx -= ctx.measureText(tag).width + 12;
  }

  // Y-axis label
  ctx.save();
  ctx.translate(15, padT + mainH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillStyle = pal.muted;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillText("Normalized intensity", 0, 0);
  ctx.restore();

  // --- Residuals subplot ---
  const resTop = padT + mainH + gap;
  const resid = c.residualSelected;
  let maxAbsR = 0.01;
  for (let i = analysis.bleachFrame; i < n; i++) {
    if (resid[i] != null && Math.abs(resid[i]) > maxAbsR) maxAbsR = Math.abs(resid[i]);
  }
  maxAbsR *= 1.15;
  const yRes = (r) => resTop + 0.5 * resH - (r / maxAbsR) * (0.45 * resH);

  ctx.strokeStyle = pal.grid;
  ctx.beginPath();
  ctx.moveTo(padL, resTop + 0.5 * resH);
  ctx.lineTo(padL + plotW, resTop + 0.5 * resH);
  ctx.stroke();

  if (active) {
    ctx.fillStyle = pal.selectedFit;
    for (let i = analysis.bleachFrame; i < n; i++) {
      if (resid[i] == null) continue;
      ctx.beginPath();
      ctx.arc(xOf(times[i]), yRes(resid[i]), 2.0, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
  ctx.strokeStyle = pal.axis;
  ctx.strokeRect(padL, resTop, plotW, resH);

  ctx.fillStyle = pal.muted;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "right";
  ctx.textBaseline = "top";
  ctx.fillText(`+${maxAbsR.toFixed(3)}`, padL - 6, resTop + 2);
  ctx.textBaseline = "bottom";
  ctx.fillText(`−${maxAbsR.toFixed(3)}`, padL - 6, resTop + resH - 2);

  // X-axis ticks & label
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (const xt of xTicks) {
    ctx.fillText(fmtNum(xt, 1), xOf(xt), resTop + resH + 6);
  }
  ctx.fillText("Time (s)", padL + plotW / 2, resTop + resH + 22);
}

/**
 * Render an immediate pre-run preview of a loaded CSV/TSV FRAP table (raw bleach, optional
 * reference, and optional background traces) so tabular inputs are visible right away.
 */
export function renderTablePreview(canvas, tablePreview) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pal = themeColors();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const times = tablePreview?.timeSec;
  const bleach = tablePreview?.bleach;
  const n = times?.length ?? 0;
  if (n < 2 || !bleach) return;

  const series = [
    { arr: bleach, label: `Bleach (${tablePreview.columns?.bleach?.name ?? "bleach"})`, color: pal.dataPoint, dash: null },
  ];
  if (tablePreview.reference) {
    series.push({
      arr: tablePreview.reference,
      label: `Ref (${tablePreview.columns?.reference?.name ?? "ref"})`,
      color: pal.selectedFit,
      dash: [6, 4],
    });
  }
  if (tablePreview.background) {
    series.push({
      arr: tablePreview.background,
      label: `Bg (${tablePreview.columns?.background?.name ?? "bg"})`,
      color: pal.alt1,
      dash: [2, 3],
    });
  }

  const compact = w < 540;
  const padL = compact ? 54 : 68;
  const padR = compact ? 14 : 24;
  const padT = compact ? 46 : 34;
  const padB = 42;
  const plotW = Math.max(120, w - padL - padR);
  const plotH = Math.max(140, h - padT - padB);

  const tMin = times[0];
  const tMax = times[n - 1];
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const s of series) {
    for (let i = 0; i < n; i++) {
      const v = s.arr[i];
      if (!Number.isFinite(v)) continue;
      if (v < yMin) yMin = v;
      if (v > yMax) yMax = v;
    }
  }
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) return;
  const ySpan = Math.max(yMax - yMin, Math.max(Math.abs(yMin), Math.abs(yMax)) * 1e-6, 1e-6);
  yMin -= 0.08 * ySpan;
  yMax += 0.1 * ySpan;

  const tSpan = Math.max(tMax - tMin, Math.max(Math.abs(tMin), Math.abs(tMax)) * 1e-9, 1e-9);
  const yRange = Math.max(yMax - yMin, Math.max(Math.abs(yMin), Math.abs(yMax)) * 1e-9, 1e-9);
  const xOf = (t) => padL + ((t - tMin) / tSpan) * plotW;
  const yOf = (y) => padT + (1 - (y - yMin) / yRange) * plotH;

  ctx.strokeStyle = pal.grid;
  ctx.lineWidth = 1;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.fillStyle = pal.muted;

  for (const yt of niceTicks(yMin, yMax, 5)) {
    const py = yOf(yt);
    ctx.beginPath();
    ctx.moveTo(padL, py);
    ctx.lineTo(padL + plotW, py);
    ctx.stroke();
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(fmtNum(yt, 2), padL - 8, py);
  }
  const xTicks = niceTicks(tMin, tMax, 6);
  for (const xt of xTicks) {
    const px = xOf(xt);
    ctx.beginPath();
    ctx.moveTo(px, padT);
    ctx.lineTo(px, padT + plotH);
    ctx.stroke();
  }

  for (const s of series) {
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.dash ? 1.6 : 2.0;
    if (s.dash) ctx.setLineDash(s.dash);
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const px = xOf(times[i]);
      const py = yOf(s.arr[i]);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.restore();
  }

  ctx.fillStyle = pal.dataPoint;
  for (let i = 0; i < n; i++) {
    ctx.beginPath();
    ctx.arc(xOf(times[i]), yOf(bleach[i]), n > 200 ? 1.8 : 2.6, 0, 2 * Math.PI);
    ctx.fill();
  }

  ctx.strokeStyle = pal.axis;
  ctx.lineWidth = 1;
  ctx.strokeRect(padL, padT, plotW, plotH);

  ctx.fillStyle = pal.text;
  ctx.font = compact ? "600 11px Inter, system-ui, sans-serif" : "600 12px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  const dur = tablePreview.durationSec ?? (tMax - tMin);
  const title = compact
    ? `Raw table (${n} pts)`
    : `Raw table preview · ${n} pts (${dur.toFixed(1)} s) · Analyze FRAP to fit`;
  ctx.fillText(title, padL, 10);

  let lx = padL + plotW;
  const ly = compact ? 26 : 11;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "right";
  for (const s of [...series].reverse()) {
    ctx.fillStyle = s.color;
    ctx.fillText(s.label, lx, ly);
    lx -= ctx.measureText(s.label).width + 12;
  }

  ctx.save();
  ctx.translate(15, padT + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillStyle = pal.muted;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillText("Raw intensity", 0, 0);
  ctx.restore();

  ctx.fillStyle = pal.muted;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (const xt of xTicks) {
    ctx.fillText(fmtNum(xt, 1), xOf(xt), padT + plotH + 6);
  }
  ctx.fillText("Time (s)", padL + plotW / 2, padT + plotH + 22);
}

/**
 * Render a 2D movie frame with Inferno fluorescence LUT and Bleach (cyan) / Reference (lime) /
 * Background (dashed white) ROI overlays. Returns the rendered image rect for click-to-place ROI.
 */
export function renderMovieView(canvas, movieState, frameIndex, analysis, previewCircleRoi = null) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pal = themeColors();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  if (!movieState?.framesData) return null;
  const { width: iw, height: ih, frames: nFrames, framesData, timeSec } = movieState;
  const fIdx = Math.min(nFrames - 1, Math.max(0, frameIndex));
  const plane = iw * ih;
  const off = fIdx * plane;

  // Compute robust contrast window from frame 0
  if (movieState.vMin == null || movieState.vMax == null) {
    const sample = new Float64Array(plane);
    for (let i = 0; i < plane; i++) sample[i] = framesData[i];
    sample.sort();
    movieState.vMin = sample[Math.floor(0.01 * plane)];
    movieState.vMax = Math.max(movieState.vMin + 1, sample[Math.floor(0.995 * plane)]);
  }
  const { vMin, vMax } = movieState;

  const offCanvas = document.createElement("canvas");
  offCanvas.width = iw;
  offCanvas.height = ih;
  const octx = offCanvas.getContext("2d");
  const imgData = octx.createImageData(iw, ih);
  const px = imgData.data;
  const invSpan = 255 / Math.max(vMax - vMin, 1e-9);
  const bitmask = analysis?.bitmask ?? null;

  for (let i = 0; i < plane; i++) {
    const v = Math.min(255, Math.max(0, Math.round((framesData[off + i] - vMin) * invSpan)));
    let r = INFERNO_LUT[v * 3];
    let g = INFERNO_LUT[v * 3 + 1];
    let b = INFERNO_LUT[v * 3 + 2];

    if (bitmask) {
      const code = bitmask[i];
      // Subtle tint for reference (bit 1) and background (bit 2)
      if ((code & 2) === 2 && (code & 1) === 0) {
        g = Math.min(255, Math.round(g * 0.85 + 32));
      } else if ((code & 4) === 4) {
        b = Math.min(255, Math.round(b * 0.85 + 28));
      }
    }
    const p = i * 4;
    px[p] = r;
    px[p + 1] = g;
    px[p + 2] = b;
    px[p + 3] = 255;
  }
  octx.putImageData(imgData, 0, 0);

  const tStr = timeSec?.[fIdx] != null ? `${timeSec[fIdx].toFixed(2)} s` : `idx ${fIdx}`;
  const bleachTag = analysis?.bleachFrame === fIdx ? " · BLEACH FRAME" : "";
  const frameText = `Frame ${fIdx + 1}/${nFrames} (idx ${fIdx}, ${tStr})${bleachTag}`;
  const legendText = w < 540 ? "Cyan: Bleach · Green: Ref · Blue: Bg" : "Cyan: Bleach · Green tint: Reference · Blue tint: Background";

  ctx.font = "600 12px Inter, system-ui, sans-serif";
  const frameWidth = ctx.measureText(frameText).width;
  ctx.font = "11px Inter, system-ui, sans-serif";
  const legendWidth = ctx.measureText(legendText).width;

  const pad = 28;
  const computeLayout = (topPad) => {
    const scale = Math.min((w - 2 * pad) / iw, (h - topPad - pad) / ih);
    const drawW = iw * scale;
    const drawH = ih * scale;
    const dx = Math.round((w - drawW) / 2);
    const dy = Math.round(topPad + (h - topPad - pad - drawH) / 2);
    return { scale, drawW, drawH, dx, dy };
  };
  let geom = computeLayout(28);
  const stackedHeader = frameWidth + legendWidth + 16 > geom.drawW;
  if (stackedHeader) {
    geom = computeLayout(44);
  }
  const { scale, drawW, drawH, dx, dy } = geom;

  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(offCanvas, dx, dy, drawW, drawH);

  // Draw crisp bleach circle outline (from analysis or pre-run explicit circle settings)
  const roi = analysis?.roiSummary;
  const circle = roi?.bleachCenterPx && roi?.bleachRadiusPx
    ? { x: roi.bleachCenterPx.x, y: roi.bleachCenterPx.y, radiusPx: roi.bleachRadiusPx }
    : previewCircleRoi;
  if (circle) {
    ctx.save();
    ctx.strokeStyle = "#22d3ee";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(
      dx + (circle.x + 0.5) * scale,
      dy + (circle.y + 0.5) * scale,
      circle.radiusPx * scale,
      0,
      2 * Math.PI,
    );
    ctx.stroke();
    ctx.restore();
  }

  // Header caption
  ctx.fillStyle = pal.text;
  ctx.font = "600 12px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(frameText, dx, 8);

  ctx.fillStyle = pal.muted;
  ctx.font = "11px Inter, system-ui, sans-serif";
  if (stackedHeader) {
    ctx.textAlign = "left";
    ctx.fillText(legendText, dx, 25);
  } else {
    ctx.textAlign = "right";
    ctx.fillText(legendText, dx + drawW, 9);
  }

  return { dx, dy, scale, iw, ih, logicalW: w, logicalH: h };
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Render semantic HTML summary cards, model comparison table, QC metrics, and warnings.
 */
export function renderMetricsReport(container, analysis) {
  const sel = analysis.selectedModel !== "none" ? analysis.models[analysis.selectedModel] : null;
  const soum = analysis.models.soumpasis;
  const qc = analysis.qc;

  const mfDisplay = sel?.mobileFraction != null ? `${(sel.mobileFraction * 100).toFixed(1)}%` : "—";
  const ifDisplay =
    sel?.immobileFraction != null
      ? `${(sel.immobileFraction * 100).toFixed(1)}%`
      : sel?.excessRecovery
        ? "Suppressed (Mf > 100%)"
        : "—";
  const dDisplay =
    soum?.identifiable && soum?.diffusionUm2PerSec != null
      ? `${fmtNum(soum.diffusionUm2PerSec, 4)} µm²/s`
      : !soum?.identifiable
        ? "N/A (Soumpasis fit not identifiable)"
        : "N/A (unconfirmed / uncalibrated)";

  const rowsHtml = ["single_exp", "double_exp", "soumpasis"]
    .map((id) => {
      const m = analysis.models[id];
      const isSel = analysis.selectedModel === id;
      const tHalfStr =
        m.halfTimeSec != null
          ? `${fmtNum(m.halfTimeSec, 2)} s${m.halfTimeSeSec != null ? ` ± ${fmtNum(m.halfTimeSeSec, 2)}` : ""}`
          : "—";
      const mfStr =
        m.mobileFraction != null
          ? `${(m.mobileFraction * 100).toFixed(1)}%${m.mobileFractionSe != null ? ` ± ${(m.mobileFractionSe * 100).toFixed(1)}%` : ""}`
          : "—";
      const dStr =
        m.diffusionUm2PerSec != null
          ? `${fmtNum(m.diffusionUm2PerSec, 4)}${m.diffusionSeUm2PerSec != null ? ` ± ${fmtNum(m.diffusionSeUm2PerSec, 4)}` : ""}`
          : "—";
      const status = isSel ? "Selected" : m.identifiable ? "Identifiable" : `Rejected (${m.identifiabilityNotes[0] ?? "unidentifiable"})`;
      return `<tr>
        <td><strong>${escapeHtml(m.label)}</strong></td>
        <td>${escapeHtml(status)}</td>
        <td>${escapeHtml(tHalfStr)}</td>
        <td>${escapeHtml(mfStr)}</td>
        <td>${escapeHtml(dStr)}</td>
        <td>${m.r2 != null ? m.r2.toFixed(4) : "—"}</td>
        <td>${m.aicc != null ? m.aicc.toFixed(1) : "—"}</td>
        <td>${m.deltaAicc != null ? m.deltaAicc.toFixed(1) : "—"}</td>
      </tr>`;
    })
    .join("");

  const warningsHtml =
    analysis.warnings.length > 0
      ? `<h4>Quality &amp; model notes</h4><ul>${analysis.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>`
      : "";

  container.innerHTML = `
    <h3>FRAP Summary · ${escapeHtml(sel ? sel.label : "No identifiable kinetic fit")}</h3>
    <p>
      Half-time t½: <strong>${sel?.halfTimeSec != null ? `${fmtNum(sel.halfTimeSec, 2)} s` : "—"}</strong> ·
      Mobile fraction: <strong>${escapeHtml(mfDisplay)}</strong> ·
      Immobile fraction: <strong>${escapeHtml(ifDisplay)}</strong> ·
      Apparent D (Soumpasis): <strong>${escapeHtml(dDisplay)}</strong> ·
      Bleach depth: <strong>${(qc.bleachDepth * 100).toFixed(1)}%</strong> (frame ${qc.bleachFrame})
    </p>
    <p>
      Normalization: <strong>${escapeHtml(analysis.normalization.effectiveMode)}</strong> ·
      Frames (pre / post): <strong>${qc.prebleachFrames} / ${qc.postbleachFrames}</strong> ·
      Gap ratio (inst. / 10-frame): <strong>${qc.gapRatioInstantaneous != null ? `${qc.gapRatioInstantaneous.toFixed(3)} / ${qc.gapRatio10.toFixed(3)}` : "N/A"}</strong> ·
      Acquisition photobleaching: <strong>${qc.acquisitionPhotobleaching != null ? `${(qc.acquisitionPhotobleaching * 100).toFixed(1)}%` : "N/A"}</strong> ·
      Lag-1 autocorr: <strong>${sel?.lag1Autocorr != null ? sel.lag1Autocorr.toFixed(2) : "—"}</strong>
    </p>
    <h4>Model comparison (AICc &amp; conditional 1σ SE)</h4>
    <table>
      <thead>
        <tr>
          <th>Model</th>
          <th>Status</th>
          <th>t½ (s)</th>
          <th>Mobile fraction</th>
          <th>Apparent D (µm²/s)</th>
          <th>R²</th>
          <th>AICc</th>
          <th>ΔAICc</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    ${warningsHtml}
  `;
}
