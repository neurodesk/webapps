/**
 * Canvas 2D multi-panel renderer and accessible HTML report builder for EMG Explorer.
 * Reads palette tokens from CSS custom properties on :root for automatic light/dark theming.
 */

function readPalette() {
  const cs = getComputedStyle(document.documentElement);
  const get = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  const isDark = document.documentElement.getAttribute("data-neurodesk-theme") === "dark";
  return {
    bg: get("--nd-color-surface", isDark ? "#141619" : "#ffffff"),
    panelBg: get("--nd-color-surface-alt", isDark ? "#1b1e23" : "#f7f8fa"),
    text: get("--nd-color-text", isDark ? "#e6e8ec" : "#1a1d21"),
    muted: get("--nd-color-text-muted", isDark ? "#9aa3b2" : "#5c6470"),
    border: get("--nd-color-border", isDark ? "#2d323b" : "#dce1e8"),
    grid: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)",
    accent: get("--nd-color-accent", "#2b8a3e"),
    wave: isDark ? "#5c9ce6" : "#2563eb",
    envelope: isDark ? "#f59f00" : "#d97706",
    tkeo: isDark ? "#c084fc" : "#7c3aed",
    threshold: isDark ? "#f87171" : "#dc2626",
    burstFill: isDark ? "rgba(43, 138, 62, 0.24)" : "rgba(43, 138, 62, 0.16)",
    baseFill: isDark ? "rgba(148, 163, 184, 0.2)" : "rgba(100, 116, 139, 0.14)",
    mdf: isDark ? "#38bdf8" : "#0284c7",
    mnf: isDark ? "#fb923c" : "#ea580c",
  };
}

function setupCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(320, Math.round(rect.width));
  const height = Math.max(240, Math.round(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width, height };
}

function clipText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 4 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function drawAxesBox(ctx, box, pal, title, xLabel, yLabel, xMin, xMax, yMin, yMax) {
  ctx.fillStyle = pal.panelBg;
  ctx.fillRect(box.x, box.y, box.w, box.h);
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(box.x, box.y, box.w, box.h);

  // Horizontal grid + y ticks
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const yTicks = 4;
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
    const lbl = Math.abs(val) >= 1000 ? val.toExponential(1) : Math.abs(val) >= 10 ? val.toFixed(0) : val.toFixed(1);
    ctx.fillText(lbl, box.x - 6, py);
  }

  // Vertical grid + x ticks
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const xTicks = 5;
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
    ctx.fillText(val.toFixed(1), px, box.y + box.h + 5);
  }

  // Title & axis labels
  ctx.fillStyle = pal.text;
  ctx.font = "600 12px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "bottom";
  ctx.fillText(clipText(ctx, title, box.w), box.x, box.y - 6);

  if (xLabel) {
    ctx.fillStyle = pal.muted;
    ctx.font = "11px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText(xLabel, box.x + box.w / 2, box.y + box.h + 18);
  }
  if (yLabel) {
    ctx.save();
    ctx.fillStyle = pal.muted;
    ctx.font = "11px Inter, system-ui, sans-serif";
    ctx.translate(box.x - 56, box.y + box.h / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(yLabel, 0, 0);
    ctx.restore();
  }
}

function drawMinMaxSeries(ctx, box, trace, yMin, yMax, color) {
  const bins = trace.bins;
  if (bins < 2) return;
  const span = yMax - yMin || 1;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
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

function drawLineSeries(ctx, box, arr, yMin, yMax, color, lineWidth = 1.6) {
  const n = arr.length;
  if (n < 2) return;
  const span = yMax - yMin || 1;
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  for (let i = 0; i < n; i += 1) {
    const px = box.x + (i / (n - 1)) * box.w;
    const py = box.y + box.h - ((arr[i] - yMin) / span) * box.h;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();
}

export function renderPreviewPlot(canvas, preview, channelIndex = 0) {
  const { ctx, width, height } = setupCanvas(canvas);
  const pal = readPalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, width, height);

  const ch = preview.previewChannels[channelIndex] ?? preview.previewChannels[0];
  if (!ch) return;

  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < ch.trace.bins; i += 1) {
    if (ch.trace.min[i] < lo) lo = ch.trace.min[i];
    if (ch.trace.max[i] > hi) hi = ch.trace.max[i];
  }
  const pad = Math.max(1e-3, (hi - lo) * 0.1);
  const t0 = preview.timeOriginSec ?? 0;
  const box = { x: 74, y: 34, w: width - 94, h: height - 76 };
  drawAxesBox(
    ctx,
    box,
    pal,
    `Raw preview — ${ch.name} (${preview.sampleRateHz} Hz, ${preview.durationSec.toFixed(2)} s)`,
    "Time (s)",
    preview.outputUnit,
    t0,
    t0 + preview.durationSec,
    lo - pad,
    hi + pad,
  );
  drawMinMaxSeries(ctx, box, ch.trace, lo - pad, hi + pad, pal.wave);
}

export function renderSignalAndBursts(canvas, analysis, channelIndex = 0) {
  const { ctx, width, height } = setupCanvas(canvas);
  const pal = readPalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, width, height);

  const chMeta = analysis.summary.channels[channelIndex] ?? analysis.summary.channels[0];
  const chPlot = analysis.plotChannels[channelIndex] ?? analysis.plotChannels[0];
  if (!chMeta || !chPlot) return;

  const t0 = analysis.summary.metadata.timeOriginSec ?? 0;
  const dur = analysis.summary.metadata.durationSec;
  const unit = analysis.summary.metadata.outputUnit;
  const topH = Math.round((height - 118) * 0.6);
  const botH = Math.max(80, height - 118 - topH);
  const topBox = { x: 74, y: 28, w: width - 94, h: topH };
  const botBox = { x: 74, y: topBox.y + topBox.h + 52, w: width - 94, h: botH };

  // Conditioned amplitude range
  let maxAbs = 0;
  for (let i = 0; i < chPlot.conditioned.bins; i += 1) {
    const m = Math.max(Math.abs(chPlot.conditioned.min[i]), Math.abs(chPlot.conditioned.max[i]));
    if (m > maxAbs) maxAbs = m;
  }
  const yLim = maxAbs > 0 ? maxAbs * 1.12 : 1;

  drawAxesBox(
    ctx,
    topBox,
    pal,
    `${chMeta.name} — Conditioned sEMG & ${analysis.summary.parameters.envelopeMode.toUpperCase()} envelope (${chMeta.bursts.length} bursts)`,
    "",
    unit,
    t0,
    t0 + dur,
    -yLim,
    yLim,
  );

  // Baseline span shading
  if (chMeta.baseline.status === "ok" && dur > 0) {
    const bx1 = topBox.x + ((chMeta.baseline.startSec - t0) / dur) * topBox.w;
    const bx2 = topBox.x + ((chMeta.baseline.endSec - t0) / dur) * topBox.w;
    ctx.fillStyle = pal.baseFill;
    ctx.fillRect(bx1, topBox.y, Math.max(2, bx2 - bx1), topBox.h);
  }

  // Burst span shading
  ctx.fillStyle = pal.burstFill;
  for (const b of chMeta.bursts) {
    const x1 = topBox.x + ((b.onsetSec - t0) / dur) * topBox.w;
    const x2 = topBox.x + ((b.offsetSec - t0) / dur) * topBox.w;
    ctx.fillRect(x1, topBox.y, Math.max(1.5, x2 - x1), topBox.h);
  }

  drawMinMaxSeries(ctx, topBox, chPlot.conditioned, -yLim, yLim, pal.wave);

  // Overlay amplitude envelope (only if physical units match waveform axis, else scaled into positive half)
  const isPhysical = analysis.summary.parameters.normalizationMode === "physical";
  if (isPhysical) {
    drawLineSeries(ctx, topBox, chPlot.envelope, -yLim, yLim, pal.envelope, 1.8);
  } else {
    let envMax = 0;
    for (let i = 0; i < chPlot.envelope.length; i += 1) {
      if (chPlot.envelope[i] > envMax) envMax = chPlot.envelope[i];
    }
    const scale = envMax > 0 ? (0.9 * yLim) / envMax : 1;
    const scaled = Float64Array.from(chPlot.envelope, (v) => v * scale);
    drawLineSeries(ctx, topBox, scaled, -yLim, yLim, pal.envelope, 1.8);
  }

  // Bottom subplot: smoothed TKEO + threshold
  let tkeoMax = 0;
  for (let i = 0; i < chPlot.tkeo.length; i += 1) {
    if (chPlot.tkeo[i] > tkeoMax) tkeoMax = chPlot.tkeo[i];
  }
  if (chPlot.tkeoThreshold !== null && chPlot.tkeoThreshold > tkeoMax) {
    tkeoMax = chPlot.tkeoThreshold;
  }
  const tLim = tkeoMax > 0 ? tkeoMax * 1.12 : 1;

  drawAxesBox(
    ctx,
    botBox,
    pal,
    `TKEO smoothed energy (${analysis.summary.parameters.tkeoSmoothHz} Hz LP) & threshold k = ${analysis.summary.parameters.tkeoK}`,
    "Time (s)",
    `${unit}²`,
    t0,
    t0 + dur,
    0,
    tLim,
  );

  ctx.fillStyle = pal.burstFill;
  for (const b of chMeta.bursts) {
    const x1 = botBox.x + ((b.onsetSec - t0) / dur) * botBox.w;
    const x2 = botBox.x + ((b.offsetSec - t0) / dur) * botBox.w;
    ctx.fillRect(x1, botBox.y, Math.max(1.5, x2 - x1), botBox.h);
  }

  drawLineSeries(ctx, botBox, chPlot.tkeo, 0, tLim, pal.tkeo, 1.4);

  if (chPlot.tkeoThreshold !== null && Number.isFinite(chPlot.tkeoThreshold)) {
    const py = botBox.y + botBox.h - (chPlot.tkeoThreshold / tLim) * botBox.h;
    ctx.save();
    ctx.strokeStyle = pal.threshold;
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(botBox.x, py);
    ctx.lineTo(botBox.x + botBox.w, py);
    ctx.stroke();
    ctx.restore();
  }
}

export function renderSpectrumAndFatigue(canvas, analysis, channelIndex = 0) {
  const { ctx, width, height } = setupCanvas(canvas);
  const pal = readPalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, width, height);

  const chMeta = analysis.summary.channels[channelIndex] ?? analysis.summary.channels[0];
  const chPlot = analysis.plotChannels[channelIndex] ?? analysis.plotChannels[0];
  if (!chMeta || !chPlot) return;

  const { lowCutHz, highCutHz } = analysis.summary.parameters;
  const fs = analysis.summary.metadata.sampleRateHz;
  const nyq = fs / 2;
  const unit = analysis.summary.metadata.outputUnit;

  const topH = Math.round((height - 126) * 0.47);
  const botH = Math.max(90, height - 126 - topH);
  const topBox = { x: 74, y: 28, w: width - 94, h: topH };
  const botBox = { x: 74, y: topBox.y + topBox.h + 58, w: width - 94, h: botH };

  // Top: Welch PSD
  const freqs = chPlot.psdFreqs;
  const psd = chPlot.psdValues;
  let maxPsd = 0;
  for (let i = 0; i < psd.length; i += 1) {
    if (freqs[i] >= lowCutHz && freqs[i] <= highCutHz && psd[i] > maxPsd) {
      maxPsd = psd[i];
    }
  }
  const pLim = maxPsd > 0 ? maxPsd * 1.15 : 1;

  drawAxesBox(
    ctx,
    topBox,
    pal,
    `${chMeta.name} — Welch PSD (MDF = ${chMeta.summary.wholeMdfHz?.toFixed(1) ?? "—"} Hz, MNF = ${chMeta.summary.wholeMnfHz?.toFixed(1) ?? "—"} Hz)`,
    "Frequency (Hz)",
    `${unit}²/Hz`,
    0,
    nyq,
    0,
    pLim,
  );

  // Shaded passband
  const xLow = topBox.x + (lowCutHz / nyq) * topBox.w;
  const xHigh = topBox.x + (highCutHz / nyq) * topBox.w;
  ctx.fillStyle = pal.baseFill;
  ctx.fillRect(xLow, topBox.y, Math.max(1, xHigh - xLow), topBox.h);

  if (freqs.length > 1) {
    ctx.strokeStyle = pal.wave;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < freqs.length; i += 1) {
      const px = topBox.x + (freqs[i] / nyq) * topBox.w;
      const py = topBox.y + topBox.h - Math.min(1, psd[i] / pLim) * topBox.h;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
  }

  // MDF and MNF vertical markers
  for (const [val, color, label] of [
    [chMeta.summary.wholeMdfHz, pal.mdf, "MDF"],
    [chMeta.summary.wholeMnfHz, pal.mnf, "MNF"],
  ]) {
    if (typeof val === "number" && Number.isFinite(val)) {
      const px = topBox.x + (val / nyq) * topBox.w;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(px, topBox.y);
      ctx.lineTo(px, topBox.y + topBox.h);
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.font = "600 11px Inter, system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(`${label} ${val.toFixed(1)}`, Math.min(px + 4, topBox.x + topBox.w - 64), topBox.y + (label === "MDF" ? 6 : 20));
      ctx.restore();
    }
  }

  // Bottom: Contiguous sliding-window fatigue trajectory
  const fat = chMeta.fatigue;
  const t0 = analysis.summary.metadata.timeOriginSec ?? 0;
  if (fat.status !== "ok" || !fat.windows.length) {
    drawAxesBox(
      ctx,
      botBox,
      pal,
      `Spectral fatigue trajectory (${fat.status.replace(/_/g, " ")})`,
      "Time (s)",
      "Hz",
      t0,
      t0 + analysis.summary.metadata.durationSec,
      lowCutHz,
      Math.min(highCutHz, 200),
    );
    ctx.fillStyle = pal.muted;
    ctx.font = "12px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(
      fat.note || "Insufficient contiguous active windows (minimum 4 required).",
      botBox.x + botBox.w / 2,
      botBox.y + botBox.h / 2,
    );
    return;
  }

  const wins = fat.windows;
  const xMin = wins[0].centerSec;
  const xMax = Math.max(xMin + 1, wins[wins.length - 1].centerSec);
  let yLo = Infinity;
  let yHi = -Infinity;
  for (const w of wins) {
    yLo = Math.min(yLo, w.mdfHz, w.mnfHz);
    yHi = Math.max(yHi, w.mdfHz, w.mnfHz);
  }
  const yPad = Math.max(5, (yHi - yLo) * 0.15);
  const pTag = fat.overlappingWindows ? "nominal p" : "p";
  const fatTitle =
    `Contiguous fatigue (${wins.length} win) — MDF ${fat.mdf.slopePerSec.toFixed(3)} Hz/s ` +
    `(R²=${fat.mdf.r2.toFixed(2)}, ${pTag}=${fat.mdf.pValue.toFixed(3)}) · ` +
    `MNF ${fat.mnf.slopePerSec.toFixed(3)} Hz/s (${pTag}=${fat.mnf.pValue.toFixed(4)})`;

  drawAxesBox(ctx, botBox, pal, fatTitle, "Window center time (s)", "Hz", xMin, xMax, yLo - yPad, yHi + yPad);

  const mapX = (t) => botBox.x + ((t - xMin) / (xMax - xMin)) * botBox.w;
  const mapY = (hz) => botBox.y + botBox.h - ((hz - (yLo - yPad)) / (yHi - yLo + 2 * yPad)) * botBox.h;

  for (const [key, fit, color] of [
    ["mdfHz", fat.mdf, pal.mdf],
    ["mnfHz", fat.mnf, pal.mnf],
  ]) {
    // Points + line
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    wins.forEach((w, idx) => {
      const px = mapX(w.centerSec);
      const py = mapY(w[key]);
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();
    for (const w of wins) {
      ctx.beginPath();
      ctx.arc(mapX(w.centerSec), mapY(w[key]), 3, 0, Math.PI * 2);
      ctx.fill();
    }
    // OLS trend line
    if (fit) {
      const y0 = fit.intercept;
      const y1 = fit.intercept + fit.slopePerSec * wins[wins.length - 1].elapsedSec;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(mapX(wins[0].centerSec), mapY(y0));
      ctx.lineTo(mapX(wins[wins.length - 1].centerSec), mapY(y1));
      ctx.stroke();
      ctx.restore();
    }
  }
}

export function renderAllChannelsOverview(canvas, analysis, focusedIndex = 0) {
  const { ctx, width, height } = setupCanvas(canvas);
  const pal = readPalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, width, height);

  const channels = analysis.summary.channels;
  const plots = analysis.plotChannels;
  const nCh = channels.length;
  if (!nCh) return;

  const t0 = analysis.summary.metadata.timeOriginSec ?? 0;
  const dur = analysis.summary.metadata.durationSec;
  const left = 165;
  const right = 20;
  const top = 26;
  const bottom = 36;
  const w = Math.max(120, width - left - right);
  const laneGap = 8;
  const laneH = Math.max(24, (height - top - bottom - laneGap * (nCh - 1)) / nCh);

  ctx.fillStyle = pal.text;
  ctx.font = "600 12px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "bottom";
  ctx.fillText(
    `All ${nCh} channels — ${analysis.summary.parameters.envelopeMode.toUpperCase()} envelope & TKEO bursts (${dur.toFixed(2)} s)`,
    left,
    top - 6,
  );

  for (let c = 0; c < nCh; c += 1) {
    const ch = channels[c];
    const plot = plots[c];
    const y = top + c * (laneH + laneGap);
    const box = { x: left, y, w, h: laneH };

    ctx.fillStyle = pal.panelBg;
    ctx.fillRect(box.x, box.y, box.w, box.h);
    ctx.strokeStyle = c === focusedIndex ? pal.accent : pal.border;
    ctx.lineWidth = c === focusedIndex ? 1.8 : 1;
    ctx.strokeRect(box.x, box.y, box.w, box.h);

    ctx.fillStyle = pal.burstFill;
    for (const b of ch.bursts) {
      const x1 = box.x + ((b.onsetSec - t0) / dur) * box.w;
      const x2 = box.x + ((b.offsetSec - t0) / dur) * box.w;
      ctx.fillRect(x1, box.y, Math.max(1.5, x2 - x1), box.h);
    }

    let envMax = 0;
    for (let i = 0; i < plot.envelope.length; i += 1) {
      if (plot.envelope[i] > envMax) envMax = plot.envelope[i];
    }
    drawLineSeries(ctx, box, plot.envelope, 0, envMax > 0 ? envMax * 1.1 : 1, c === focusedIndex ? pal.accent : pal.wave, 1.5);

    ctx.fillStyle = c === focusedIndex ? pal.accent : pal.text;
    ctx.font = c === focusedIndex ? "600 11px Inter, system-ui, sans-serif" : "11px Inter, system-ui, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    const shortName = ch.name.length > 22 ? `${ch.name.slice(0, 21)}…` : ch.name;
    ctx.fillText(shortName, left - 8, y + laneH / 2);
  }

  // Time axis along bottom
  ctx.fillStyle = pal.muted;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (let i = 0; i <= 5; i += 1) {
    const px = left + (i / 5) * w;
    ctx.fillText(`${(t0 + (i / 5) * dur).toFixed(1)} s`, px, height - bottom + 8);
  }
}

function el(tag, attrs = {}, text = "") {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  }
  if (text) node.textContent = text;
  return node;
}

export function renderMetricsReport(container, analysis, channelIndex = 0) {
  container.replaceChildren();
  const meta = analysis.summary.metadata;
  const params = analysis.summary.parameters;
  const ch = analysis.summary.channels[channelIndex] ?? analysis.summary.channels[0];
  const unit = meta.outputUnit;

  const heading = el(
    "h3",
    {},
    `${meta.filename} — ${meta.nChannels} ch · ${meta.sampleRateHz} Hz · ${meta.durationSec.toFixed(2)} s`,
  );
  container.append(heading);

  const filterNote = el(
    "p",
    {},
    `Bandpass ${params.lowCutHz}–${params.highCutHz} Hz (order ${params.filterOrder}, zero-phase ${meta.effectiveBandpassOrder}th order, −6.02 dB at cutoffs)` +
      (params.notchHz > 0 ? ` · Notch ${params.notchHz} Hz (Q=${params.notchQ})` : " · Notch off") +
      ` · Units: ${meta.inputUnit} → ${unit}`,
  );
  container.append(filterNote);

  // Per-channel summary table
  const table = el("table", { class: "nd-report-table" });
  const thead = el("thead");
  const hrow = el("tr");
  for (const col of [
    "Channel",
    "Status",
    "Dropout",
    `Base RMS (${unit})`,
    `Peak RMS (${unit})`,
    "SNR (dB)",
    "Bursts",
    "MDF (Hz)",
    "MNF (Hz)",
    "MDF slope (Hz/s)",
    "MNF slope (Hz/s)",
  ]) {
    hrow.append(el("th", {}, col));
  }
  thead.append(hrow);
  table.append(thead);

  const tbody = el("tbody");
  for (const item of analysis.summary.channels) {
    const tr = el("tr");
    const cells = [
      item.name,
      item.status,
      `${item.qc.dropoutPct.toFixed(1)}%`,
      item.qc.baselineRms !== null ? item.qc.baselineRms.toFixed(2) : "—",
      item.summary.peakRms.toFixed(1),
      item.qc.snrDb !== null ? item.qc.snrDb.toFixed(1) : "—",
      String(item.summary.burstCount),
      item.summary.wholeMdfHz !== null ? item.summary.wholeMdfHz.toFixed(1) : "—",
      item.summary.wholeMnfHz !== null ? item.summary.wholeMnfHz.toFixed(1) : "—",
      item.fatigue.mdf ? `${item.fatigue.mdf.slopePerSec.toFixed(3)} (p=${item.fatigue.mdf.pValue.toFixed(3)})` : "—",
      item.fatigue.mnf ? `${item.fatigue.mnf.slopePerSec.toFixed(3)} (p=${item.fatigue.mnf.pValue.toFixed(4)})` : "—",
    ];
    for (const c of cells) tr.append(el("td", {}, c));
    tbody.append(tr);
  }
  table.append(tbody);
  container.append(table);

  // Focused channel bursts table
  if (ch && ch.bursts.length > 0) {
    container.append(el("h4", {}, `Detected TKEO bursts — ${ch.name}`));
    const bTable = el("table", { class: "nd-report-table" });
    const bHead = el("thead");
    const bhr = el("tr");
    for (const col of ["#", "Onset (s)", "Offset (s)", "Duration (s)", `Mean RMS (${unit})`, `Peak RMS (${unit})`, `iEMG (${unit}·s)`, "MDF (Hz)", "MNF (Hz)"]) {
      bhr.append(el("th", {}, col));
    }
    bHead.append(bhr);
    bTable.append(bHead);
    const bBody = el("tbody");
    for (const b of ch.bursts) {
      const tr = el("tr");
      for (const val of [
        String(b.burstIndex),
        b.onsetSec.toFixed(3),
        b.offsetSec.toFixed(3),
        b.durationSec.toFixed(3),
        b.meanRms.toFixed(1),
        b.peakRms.toFixed(1),
        b.iEmg.toFixed(1),
        b.mdfHz !== null ? b.mdfHz.toFixed(1) : "—",
        b.mnfHz !== null ? b.mnfHz.toFixed(1) : "—",
      ]) {
        tr.append(el("td", {}, val));
      }
      bBody.append(tr);
    }
    bTable.append(bBody);
    container.append(bTable);
  }

  // Warnings & scientific notes
  const allNotes = [...meta.warnings, ...(ch?.warnings ?? [])];
  if (ch?.fatigue?.note) allNotes.push(ch.fatigue.note);
  if (allNotes.length > 0) {
    container.append(el("h4", {}, "QC & interpretation notes"));
    const ul = el("ul");
    for (const note of allNotes) ul.append(el("li", {}, note));
    container.append(ul);
  }
}
