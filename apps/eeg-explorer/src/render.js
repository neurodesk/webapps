// Theme-aware Canvas 2D interactive renderers for EEG Explorer:
//   - Traces (multi-channel scrolling EEG waveforms, event markers, scale & page controls)
//   - PSD (Welch power spectral density in dB with shaded canonical bands & IAF peak)
//   - Spectrogram (STFT time-frequency viridis heatmap)
//   - Topomap (Perrin spherical spline 96x96 scalp map with 92° head ring, nose, ears & electrodes)
//   - Band power table inside .nd-viewer-report

import { colormapRgb, HEAD_RADIUS_NORM } from "@neurodesk/eeg-explorer";

function themePalette() {
  const styles = getComputedStyle(document.documentElement);
  const get = (prop, fallback) => styles.getPropertyValue(prop).trim() || fallback;
  const isLight = document.documentElement.getAttribute("data-neurodesk-theme") === "light";
  return {
    bg: get("--nd-color-bg", isLight ? "#ffffff" : "#0b0d10"),
    surface: get("--nd-color-surface", isLight ? "#f4f5f7" : "#151921"),
    text: get("--nd-color-text", isLight ? "#18181b" : "#f4f4f5"),
    muted: get("--nd-color-text-muted", isLight ? "#52525b" : "#a1a1aa"),
    border: get("--nd-color-border", isLight ? "#d4d4d8" : "#27272a"),
    accent: get("--nd-color-accent", "#16a34a"),
    warn: "#d97706",
    bad: "#dc2626",
    isLight,
  };
}

function setupCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(300, Math.round(rect.width || 640));
  const h = Math.max(240, Math.round(rect.height || 420));
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

export function renderTracesView(canvas, locationEl, run, state) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pal = themePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const { sampleRateHz: fs, windowStartSec, nSamples, labels, data } = run.traces;
  const totalDur = nSamples / fs;
  const winSec = Math.min(state.traceWindowSec, totalDur);
  const maxStart = Math.max(0, totalDur - winSec);
  const viewOffset = Math.max(0, Math.min(maxStart, state.traceOffsetSec));
  const startSample = Math.floor(viewOffset * fs);
  const endSample = Math.min(nSamples, Math.ceil((viewOffset + winSec) * fs));
  const shownSamples = Math.max(2, endSample - startSample);

  const perPage = state.channelsPerPage;
  const chStart = Math.min(Math.max(0, state.channelPage * perPage), Math.max(0, labels.length - 1));
  const chEnd = Math.min(labels.length, chStart + perPage);
  const visibleCh = chEnd - chStart;

  const padL = 62;
  const padR = 16;
  const padT = 22;
  const padB = 30;
  const plotW = Math.max(100, w - padL - padR);
  const plotH = Math.max(100, h - padT - padB);
  const rowH = plotH / Math.max(1, visibleCh);
  const uvScale = state.uvPerDiv; // µV per half-row height

  // Time grid lines
  const tickStep = winSec <= 5 ? 0.5 : winSec <= 12 ? 1 : 2;
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.font = "11px Inter, sans-serif";
  ctx.fillStyle = pal.muted;
  ctx.textAlign = "center";

  const tAbsStart = windowStartSec + viewOffset;
  const firstTick = Math.ceil(tAbsStart / tickStep) * tickStep;
  for (let t = firstTick; t <= tAbsStart + winSec + 1e-6; t += tickStep) {
    const x = padL + ((t - tAbsStart) / winSec) * plotW;
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    ctx.fillText(`${t.toFixed(tickStep < 1 ? 1 : 0)}s`, x, padT + plotH + 16);
  }

  // Event / Trigger annotation lines
  for (const ev of run.annotations) {
    if (ev.onsetSec < tAbsStart || ev.onsetSec > tAbsStart + winSec) continue;
    const x = padL + ((ev.onsetSec - tAbsStart) / winSec) * plotW;
    ctx.save();
    ctx.strokeStyle = pal.warn;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    ctx.fillStyle = pal.warn;
    ctx.textAlign = "left";
    ctx.fillText(ev.label.slice(0, 18), Math.min(x + 3, padL + plotW - 60), padT - 6);
    ctx.restore();
  }

  // Draw each visible channel trace (min-max decimated per pixel for lossless visual peaks)
  const pixels = Math.max(2, Math.floor(plotW));
  for (let row = 0; row < visibleCh; row++) {
    const c = chStart + row;
    const midY = padT + (row + 0.5) * rowH;
    const meta = run.channelsMeta?.[c];
    const isBad = meta?.qc?.status === "bad";
    const isFocus = !run.isPreview && c === state.focusChannelIdx;

    // Channel label
    ctx.fillStyle = isBad ? pal.bad : isFocus ? pal.accent : pal.text;
    ctx.font = isFocus ? "600 11px Inter, sans-serif" : "11px Inter, sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(labels[c], padL - 8, midY + 4);

    // Subtle baseline
    ctx.strokeStyle = pal.border;
    ctx.globalAlpha = 0.35;
    ctx.beginPath();
    ctx.moveTo(padL, midY);
    ctx.lineTo(padL + plotW, midY);
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Waveform path
    const sig = data[c];
    const gainPx = (0.44 * rowH) / uvScale;
    ctx.strokeStyle = isBad ? pal.bad : isFocus ? pal.accent : pal.text;
    ctx.lineWidth = isFocus ? 1.4 : 1.0;
    ctx.beginPath();

    if (shownSamples <= pixels * 2) {
      for (let i = 0; i < shownSamples; i++) {
        const x = padL + (i / (shownSamples - 1)) * plotW;
        const y = midY - sig[startSample + i] * gainPx;
        const yc = Math.max(padT, Math.min(padT + plotH, y));
        if (i === 0) ctx.moveTo(x, yc);
        else ctx.lineTo(x, yc);
      }
    } else {
      for (let px = 0; px < pixels; px++) {
        const s0 = startSample + Math.floor((px * shownSamples) / pixels);
        const s1 = startSample + Math.max(s0 - startSample + 1, Math.floor(((px + 1) * shownSamples) / pixels));
        let lo = Infinity;
        let hi = -Infinity;
        for (let s = s0; s < Math.min(endSample, s1); s++) {
          const v = sig[s];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        const x = padL + px;
        const yHi = Math.max(padT, Math.min(padT + plotH, midY - hi * gainPx));
        const yLo = Math.max(padT, Math.min(padT + plotH, midY - lo * gainPx));
        if (px === 0) ctx.moveTo(x, yHi);
        else ctx.lineTo(x, yHi);
        ctx.lineTo(x, yLo);
      }
    }
    ctx.stroke();
  }

  // Scale bar annotation top-right
  ctx.fillStyle = pal.muted;
  ctx.font = "11px Inter, sans-serif";
  ctx.textAlign = "right";
  ctx.fillText(`Ch ${chStart + 1}–${chEnd} / ${labels.length} · ±${uvScale} µV/ch`, padL + plotW, 14);

  locationEl.textContent = run.isPreview
    ? `Raw preview (DC-removed) · ${tAbsStart.toFixed(1)}–${(tAbsStart + winSec).toFixed(1)} s · ${run.recording.sampleRateHz} Hz`
    : `Traces · ${tAbsStart.toFixed(1)}–${(tAbsStart + winSec).toFixed(1)} s · ${run.recording.sampleRateHz} Hz`;

  canvas.onpointermove = (event) => {
    const rect = canvas.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    if (mx < padL || mx > padL + plotW || my < padT || my > padT + plotH) return;
    const row = Math.min(visibleCh - 1, Math.floor((my - padT) / rowH));
    const c = chStart + row;
    const frac = (mx - padL) / plotW;
    const sample = Math.min(nSamples - 1, Math.max(0, startSample + Math.round(frac * (shownSamples - 1))));
    const tSec = windowStartSec + sample / fs;
    locationEl.textContent = `${labels[c]} · t = ${tSec.toFixed(3)} s · ${data[c][sample].toFixed(2)} µV`;
  };
}

export function renderPsdView(canvas, locationEl, run, state) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pal = themePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const freqs = run.freqsHz;
  const med = run.medianPsd;
  const focusIdx = state.focusChannelIdx;
  const focusPsd = run.channelPsds[focusIdx];
  const focusMeta = run.channelsMeta[focusIdx];
  const fMax = Math.min(freqs[freqs.length - 1], Math.max(45, run.preprocessing.lowpassHz || 70));

  const idxs = [];
  for (let i = 0; i < freqs.length; i++) {
    if (freqs[i] >= 0.5 && freqs[i] <= fMax) idxs.push(i);
  }
  const toDb = (p) => 10 * Math.log10(Math.max(p, 1e-6));
  const medDb = idxs.map((i) => toDb(med[i]));
  const focDb = idxs.map((i) => toDb(focusPsd[i]));
  const allDb = [...medDb, ...focDb];
  let yMin = Math.floor(Math.min(...allDb) / 5) * 5;
  let yMax = Math.ceil(Math.max(...allDb) / 5) * 5;
  if (yMax <= yMin) yMax = yMin + 10;

  const padL = 56;
  const padR = 20;
  const padT = 30;
  const padB = 42;
  const plotW = Math.max(100, w - padL - padR);
  const plotH = Math.max(100, h - padT - padB);
  const xOf = (f) => padL + (f / fMax) * plotW;
  const yOf = (db) => padT + ((yMax - db) / (yMax - yMin)) * plotH;

  // Shaded canonical bands
  const bandFills = [
    [1, 4, pal.isLight ? "rgba(59,130,246,0.12)" : "rgba(59,130,246,0.18)", "δ"],
    [4, 8, pal.isLight ? "rgba(34,197,94,0.12)" : "rgba(34,197,94,0.18)", "θ"],
    [8, 13, pal.isLight ? "rgba(245,158,11,0.16)" : "rgba(245,158,11,0.22)", "α"],
    [13, 30, pal.isLight ? "rgba(236,72,153,0.10)" : "rgba(236,72,153,0.16)", "β"],
    [30, 45, pal.isLight ? "rgba(139,92,246,0.10)" : "rgba(139,92,246,0.16)", "γ"],
  ];
  ctx.font = "600 11px Inter, sans-serif";
  ctx.textAlign = "center";
  for (const [bLo, bHi, fill, sym] of bandFills) {
    if (bLo >= fMax) continue;
    const x1 = xOf(bLo);
    const x2 = xOf(Math.min(bHi, fMax));
    ctx.fillStyle = fill;
    ctx.fillRect(x1, padT, x2 - x1, plotH);
    ctx.fillStyle = pal.muted;
    ctx.fillText(sym, 0.5 * (x1 + x2), padT + 14);
  }

  // Grid & axes
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(padL, padT, plotW, plotH);
  ctx.font = "11px Inter, sans-serif";
  ctx.fillStyle = pal.muted;
  const fStep = fMax <= 50 ? 5 : 10;
  for (let f = 0; f <= fMax; f += fStep) {
    const x = xOf(f);
    ctx.beginPath();
    ctx.moveTo(x, padT + plotH);
    ctx.lineTo(x, padT + plotH + 4);
    ctx.stroke();
    ctx.textAlign = "center";
    ctx.fillText(String(f), x, padT + plotH + 17);
  }
  const yStep = Math.max(5, Math.ceil((yMax - yMin) / 6 / 5) * 5);
  for (let db = yMin; db <= yMax; db += yStep) {
    const y = yOf(db);
    ctx.beginPath();
    ctx.moveTo(padL - 4, y);
    ctx.lineTo(padL, y);
    ctx.stroke();
    ctx.textAlign = "right";
    ctx.fillText(String(db), padL - 8, y + 4);
  }

  // Curves: channel median + focus channel
  const drawCurve = (vals, color, width) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    idxs.forEach((idx, k) => {
      const x = xOf(freqs[idx]);
      const y = yOf(vals[k]);
      if (k === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };
  drawCurve(medDb, pal.text, 2);
  drawCurve(focDb, pal.accent, 2);

  // Focus channel IAF marker if detected
  if (focusMeta.metrics.iafPeakHz !== null) {
    const xIaf = xOf(focusMeta.metrics.iafPeakHz);
    ctx.save();
    ctx.strokeStyle = pal.accent;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(xIaf, padT);
    ctx.lineTo(xIaf, padT + plotH);
    ctx.stroke();
    ctx.fillStyle = pal.accent;
    ctx.textAlign = "left";
    ctx.font = "600 11px Inter, sans-serif";
    ctx.fillText(`IAF ${focusMeta.metrics.iafPeakHz.toFixed(2)} Hz`, Math.min(xIaf + 4, padL + plotW - 85), padT + 28);
    ctx.restore();
  }

  // Axis titles & legend
  ctx.fillStyle = pal.text;
  ctx.font = "11px Inter, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("Frequency (Hz)", padL + plotW / 2, h - 8);
  ctx.save();
  ctx.translate(15, padT + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText("PSD (dB re 1 µV²/Hz)", 0, 0);
  ctx.restore();

  ctx.textAlign = "right";
  ctx.fillStyle = pal.text;
  ctx.fillText("— Median (good ch)", padL + plotW - 110, 18);
  ctx.fillStyle = pal.accent;
  ctx.fillText(`— ${focusMeta.label}`, padL + plotW, 18);

  locationEl.textContent = `Welch PSD · ${focusMeta.label} · α ${
    focusMeta.metrics.bands.alpha.relPct !== null ? focusMeta.metrics.bands.alpha.relPct.toFixed(1) + "%" : "n/a"
  }`;

  canvas.onpointermove = (event) => {
    const rect = canvas.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    if (mx < padL || mx > padL + plotW) return;
    const f = ((mx - padL) / plotW) * fMax;
    const k = Math.min(freqs.length - 1, Math.max(0, Math.round(f / (freqs[1] - freqs[0]))));
    locationEl.textContent = `${freqs[k].toFixed(2)} Hz · Median ${toDb(med[k]).toFixed(1)} dB · ${focusMeta.label} ${toDb(
      focusPsd[k]
    ).toFixed(1)} dB µV²/Hz`;
  };
}

export function renderSpectrogramView(canvas, locationEl, run) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pal = themePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const spec = run.spectrogram;
  const { nFreqs, nTimes, freqsHz, timesSec, powerDb, channelLabel } = spec;

  const padL = 54;
  const padR = 64;
  const padT = 28;
  const padB = 42;
  const plotW = Math.max(80, w - padL - padR);
  const plotH = Math.max(80, h - padT - padB);

  // Robust 5th–98th percentile colour window
  const sorted = Float32Array.from(powerDb).sort();
  const dbMin = sorted[Math.floor(sorted.length * 0.05)] ?? -20;
  const dbMax = Math.max(dbMin + 5, sorted[Math.floor(sorted.length * 0.98)] ?? 20);

  const off = document.createElement("canvas");
  off.width = Math.max(1, nTimes);
  off.height = Math.max(1, nFreqs);
  const octx = off.getContext("2d");
  const img = octx.createImageData(off.width, off.height);
  for (let r = 0; r < nFreqs; r++) {
    const fIdx = nFreqs - 1 - r; // high freq at top
    for (let t = 0; t < nTimes; t++) {
      const db = powerDb[fIdx * nTimes + t];
      const [R, G, B] = colormapRgb((db - dbMin) / (dbMax - dbMin));
      const p = (r * nTimes + t) * 4;
      img.data[p] = R;
      img.data[p + 1] = G;
      img.data[p + 2] = B;
      img.data[p + 3] = 255;
    }
  }
  octx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(off, padL, padT, plotW, plotH);

  ctx.strokeStyle = pal.border;
  ctx.strokeRect(padL, padT, plotW, plotH);

  // Colourbar
  const cbX = padL + plotW + 14;
  const cbW = 14;
  for (let y = 0; y < plotH; y++) {
    const [R, G, B] = colormapRgb(1 - y / Math.max(1, plotH - 1));
    ctx.fillStyle = `rgb(${R},${G},${B})`;
    ctx.fillRect(cbX, padT + y, cbW, 1.5);
  }
  ctx.strokeStyle = pal.border;
  ctx.strokeRect(cbX, padT, cbW, plotH);
  ctx.fillStyle = pal.muted;
  ctx.font = "10.5px Inter, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(`${dbMax.toFixed(0)} dB`, cbX + cbW + 4, padT + 9);
  ctx.fillText(`${dbMin.toFixed(0)} dB`, cbX + cbW + 4, padT + plotH);

  // Axes ticks
  const fMax = freqsHz[nFreqs - 1];
  const fStep = fMax <= 50 ? 5 : 10;
  ctx.textAlign = "right";
  for (let f = 0; f <= fMax; f += fStep) {
    const y = padT + (1 - f / fMax) * plotH;
    ctx.fillText(String(f), padL - 6, y + 4);
  }
  ctx.textAlign = "center";
  const t0 = timesSec[0] ?? 0;
  const t1 = timesSec[nTimes - 1] ?? t0;
  if (nTimes <= 1 || Math.abs(t1 - t0) < 1e-6) {
    ctx.fillText(`${t0.toFixed(1)}s`, padL + plotW / 2, padT + plotH + 17);
  } else {
    for (let i = 0; i <= 5; i++) {
      const frac = i / 5;
      const tVal = t0 + frac * (t1 - t0);
      ctx.fillText(`${tVal.toFixed(1)}s`, padL + frac * plotW, padT + plotH + 17);
    }
  }
  ctx.fillStyle = pal.text;
  ctx.font = "600 12px Inter, sans-serif";
  ctx.fillText(`STFT Spectrogram — ${channelLabel}`, padL + plotW / 2, 18);
  ctx.font = "11px Inter, sans-serif";
  ctx.fillText("Time (s)", padL + plotW / 2, h - 8);
  ctx.save();
  ctx.translate(15, padT + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText("Frequency (Hz)", 0, 0);
  ctx.restore();

  locationEl.textContent = `Spectrogram · ${channelLabel} · ${nTimes} frames × ${nFreqs} bins`;

  canvas.onpointermove = (event) => {
    const rect = canvas.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    if (mx < padL || mx > padL + plotW || my < padT || my > padT + plotH) return;
    const tIdx = Math.min(nTimes - 1, Math.max(0, Math.floor(((mx - padL) / plotW) * nTimes)));
    const fIdx = Math.min(nFreqs - 1, Math.max(0, Math.floor((1 - (my - padT) / plotH) * nFreqs)));
    locationEl.textContent = `${channelLabel} · t = ${timesSec[tIdx].toFixed(2)} s · f = ${freqsHz[fIdx].toFixed(
      2
    )} Hz · ${powerDb[fIdx * nTimes + tIdx].toFixed(1)} dB`;
  };
}

export function renderTopomapView(canvas, locationEl, run, state) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pal = themePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const tm = run.topomaps?.[state.topomapBand];
  if (!tm) {
    ctx.fillStyle = pal.muted;
    ctx.font = "13px Inter, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Scalp topomap unavailable (requires ≥ 4 good 10-10 channels with valid values).", w / 2, h / 2);
    locationEl.textContent = "Topomap unavailable";
    canvas.onpointermove = null;
    return;
  }

  const { gridSize, grid, minVal, maxVal, electrodes } = tm;
  const span = Math.max(1e-6, maxVal - minVal);
  const radius = Math.min(w - 130, h - 90) * 0.44;
  const cx = w * 0.46;
  const cy = h * 0.54;

  // Render interpolated scalp disk via offscreen image
  const off = document.createElement("canvas");
  off.width = gridSize;
  off.height = gridSize;
  const octx = off.getContext("2d");
  const img = octx.createImageData(gridSize, gridSize);
  for (let i = 0; i < grid.length; i++) {
    const val = grid[i];
    const p = i * 4;
    if (!Number.isFinite(val)) {
      img.data[p + 3] = 0;
      continue;
    }
    const [R, G, B] = colormapRgb((val - minVal) / span);
    img.data[p] = R;
    img.data[p + 1] = G;
    img.data[p + 2] = B;
    img.data[p + 3] = 255;
  }
  octx.putImageData(img, 0, 0);

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.clip();
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(off, cx - radius, cy - radius, radius * 2, radius * 2);
  ctx.restore();

  // Outer 120° skirt outline + 92° head circle + nose + ears
  const headR = radius * HEAD_RADIUS_NORM;
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.strokeStyle = pal.text;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, headR, 0, Math.PI * 2);
  ctx.stroke();

  // Nose
  ctx.beginPath();
  ctx.moveTo(cx - headR * 0.1, cy - headR + 1);
  ctx.lineTo(cx, cy - headR - headR * 0.15);
  ctx.lineTo(cx + headR * 0.1, cy - headR + 1);
  ctx.stroke();

  // Ears
  for (const sgn of [-1, 1]) {
    ctx.beginPath();
    ctx.ellipse(cx + sgn * (headR + 5), cy, 5, headR * 0.12, 0, sgn < 0 ? Math.PI * 0.5 : -Math.PI * 0.5, sgn < 0 ? Math.PI * 1.5 : Math.PI * 0.5);
    ctx.stroke();
  }

  // Electrodes + labels
  ctx.font = electrodes.length > 36 ? "9px Inter, sans-serif" : "10.5px Inter, sans-serif";
  ctx.textAlign = "center";
  for (const e of electrodes) {
    const ex = cx + e.u * radius;
    const ey = cy - e.v * radius;
    ctx.fillStyle = "#18181b";
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(ex, ey, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    if (electrodes.length <= 36 || ["Fp1", "Fp2", "Fz", "Cz", "Pz", "Oz", "O1", "O2", "T7", "T8", "C3", "C4"].includes(e.name)) {
      ctx.fillStyle = pal.text;
      ctx.fillText(e.name, ex, ey - 6);
    }
  }

  // Colourbar
  const cbX = cx + radius + 34;
  const cbY = cy - radius * 0.8;
  const cbH = radius * 1.6;
  const cbW = 14;
  for (let y = 0; y < cbH; y++) {
    const [R, G, B] = colormapRgb(1 - y / Math.max(1, cbH - 1));
    ctx.fillStyle = `rgb(${R},${G},${B})`;
    ctx.fillRect(cbX, cbY + y, cbW, 1.5);
  }
  ctx.strokeStyle = pal.border;
  ctx.strokeRect(cbX, cbY, cbW, cbH);
  const unit = state.topomapBand === "iaf" ? "Hz" : "%";
  ctx.fillStyle = pal.text;
  ctx.font = "11px Inter, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(`${maxVal.toFixed(1)} ${unit}`, cbX + cbW + 6, cbY + 10);
  ctx.fillText(`${minVal.toFixed(1)} ${unit}`, cbX + cbW + 6, cbY + cbH);

  const titles = {
    delta: "Delta (1–4 Hz) relative power",
    theta: "Theta (4–8 Hz) relative power",
    alpha: "Alpha (8–13 Hz) relative power",
    beta: "Beta (13–30 Hz) relative power",
    gamma: "Gamma (30–45 Hz) relative power",
    iaf: "Individual Alpha Frequency peak",
  };
  ctx.textAlign = "center";
  ctx.font = "600 13px Inter, sans-serif";
  ctx.fillText(titles[state.topomapBand] ?? state.topomapBand, cx, 22);

  locationEl.textContent = `Topomap · ${titles[state.topomapBand]} · ${electrodes.length} electrodes`;

  canvas.onpointermove = (event) => {
    const rect = canvas.getBoundingClientRect();
    const u = (event.clientX - rect.left - cx) / radius;
    const v = -(event.clientY - rect.top - cy) / radius;
    if (Math.hypot(u, v) > 1) return;
    const col = Math.min(gridSize - 1, Math.max(0, Math.floor(((u + 1) / 2) * gridSize)));
    const row = Math.min(gridSize - 1, Math.max(0, Math.floor(((1 - v) / 2) * gridSize)));
    const val = grid[row * gridSize + col];
    if (!Number.isFinite(val)) return;
    let nearest = electrodes[0];
    let bestD = Infinity;
    for (const e of electrodes) {
      const d = Math.hypot(e.u - u, e.v - v);
      if (d < bestD) {
        bestD = d;
        nearest = e;
      }
    }
    locationEl.textContent = `${titles[state.topomapBand]} · ${val.toFixed(2)} ${unit} (nearest ${nearest.name}: ${nearest.value.toFixed(2)} ${unit})`;
  };
}

export function renderMetricsReport(reportEl, run) {
  reportEl.replaceChildren();
  const s = run.summary;
  const r = run.recording;
  const lead = document.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `${r.format} · ${r.eegChannelCount} EEG channels (${r.goodChannelCount} good, ${r.mapped1010Count} 10-10 mapped) · ${r.sampleRateHz} Hz · ${r.windowDurationSec.toFixed(1)} s`;
  reportEl.append(lead);

  const note = document.createElement("p");
  const iafStr = s.iafPeakMedianHz !== null ? `IAF ${s.iafPeakMedianHz.toFixed(2)} Hz (${s.iafPeakChannelCount} ch)` : "IAF peak n/a";
  note.textContent = `Medians: RMS ${s.rmsMedianUv?.toFixed(2) ?? "—"} µV · δ ${s.bands.delta.relMedianPct?.toFixed(1) ?? "—"}% · θ ${s.bands.theta.relMedianPct?.toFixed(1) ?? "—"}% · α ${s.bands.alpha.relMedianPct?.toFixed(1) ?? "—"}% · β ${s.bands.beta.relMedianPct?.toFixed(1) ?? "—"}% · γ ${s.bands.gamma.relMedianPct?.toFixed(1) ?? "—"}% · ${iafStr}`;
  reportEl.append(note);

  if (run.warnings.length > 0) {
    const warn = document.createElement("p");
    warn.className = "nd-report-notes";
    warn.textContent = run.warnings.join(" ");
    reportEl.append(warn);
  }

  const wrap = document.createElement("div");
  wrap.className = "nd-table-scroll";
  const table = document.createElement("table");
  table.className = "nd-data-table nd-wrap-words";
  const head = table.createTHead().insertRow();
  const cols = ["Channel", "10-10", "QC", "RMS (µV)", "δ %", "θ %", "α %", "β %", "γ %", "IAF (Hz)", "CoG (Hz)", "SEF95"];
  for (const col of cols) {
    const th = document.createElement("th");
    th.textContent = col;
    head.append(th);
  }
  const body = table.createTBody();
  const fmt = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : v.toFixed(d));
  for (const ch of run.channelsMeta) {
    const tr = body.insertRow();
    const b = ch.metrics.bands;
    const cells = [
      ch.label,
      ch.canonicalName ?? "—",
      ch.qc.status === "good" ? "good" : ch.qc.flags.join(", "),
      fmt(ch.qc.rmsUv, 2),
      fmt(b.delta.relPct, 1),
      fmt(b.theta.relPct, 1),
      fmt(b.alpha.relPct, 1),
      fmt(b.beta.relPct, 1),
      fmt(b.gamma.relPct, 1),
      fmt(ch.metrics.iafPeakHz, 2),
      fmt(ch.metrics.iafCogHz, 2),
      fmt(ch.metrics.sef95Hz, 1),
    ];
    cells.forEach((txt, idx) => {
      const td = tr.insertCell();
      td.textContent = txt;
      if (idx >= 3) td.className = "nd-numeric";
    });
  }
  wrap.append(table);
  reportEl.append(wrap);
}
