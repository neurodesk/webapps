import { phasorFromLifetime } from "@neurodesk/flim-phasor";

function readThemePalette() {
  const cs = getComputedStyle(document.documentElement);
  const isLight = document.documentElement.getAttribute("data-neurodesk-theme") === "light";
  return {
    isLight,
    bg: cs.getPropertyValue("--nd-color-bg").trim() || (isLight ? "#f8fafc" : "#0b0f14"),
    surface: cs.getPropertyValue("--nd-color-surface").trim() || (isLight ? "#ffffff" : "#111827"),
    text: cs.getPropertyValue("--nd-color-text").trim() || (isLight ? "#0f172a" : "#e5e7eb"),
    muted: cs.getPropertyValue("--nd-color-text-muted").trim() || (isLight ? "#475569" : "#9ca3af"),
    border: cs.getPropertyValue("--nd-color-border").trim() || (isLight ? "#cbd5e1" : "#334155"),
  };
}

function sizeCanvas(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(240, Math.round(rect.width || 640));
  const h = Math.max(240, Math.round(rect.height || 420));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

// Smooth perceptual Inferno-like color LUT for 2D phasor density
function infernoColor(t) {
  const x = Math.min(1, Math.max(0, t));
  const stops = [
    [0.0, 20, 12, 54],
    [0.25, 108, 24, 110],
    [0.5, 187, 55, 84],
    [0.75, 243, 120, 25],
    [1.0, 252, 246, 164],
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (x <= b[0]) {
      const f = (x - a[0]) / (b[0] - a[0]);
      return [
        Math.round(a[1] + f * (b[1] - a[1])),
        Math.round(a[2] + f * (b[2] - a[2])),
        Math.round(a[3] + f * (b[3] - a[3])),
      ];
    }
  }
  return [252, 246, 164];
}

// Turbo-inspired LUT for lifetime and FRET spatial maps
function turboColor(t) {
  const x = Math.min(1, Math.max(0, t));
  const stops = [
    [0.0, 48, 18, 59],
    [0.2, 65, 98, 218],
    [0.4, 32, 184, 198],
    [0.6, 122, 232, 85],
    [0.8, 249, 179, 39],
    [1.0, 180, 24, 17],
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (x <= b[0]) {
      const f = (x - a[0]) / (b[0] - a[0]);
      return [
        Math.round(a[1] + f * (b[1] - a[1])),
        Math.round(a[2] + f * (b[2] - a[2])),
        Math.round(a[3] + f * (b[3] - a[3])),
      ];
    }
  }
  return [180, 24, 17];
}

function percentileSorted(values, p) {
  if (!values.length) return 0;
  const idx = Math.min(values.length - 1, Math.max(0, Math.floor((p / 100) * (values.length - 1))));
  return values[idx];
}

export function renderPreviewIntensity(canvas, preview) {
  const { ctx, w, h } = sizeCanvas(canvas);
  const pal = readThemePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const padTop = 34;
  const padSide = 16;
  const padBottom = 16;
  const availW = Math.max(64, w - 2 * padSide);
  const availH = Math.max(64, h - padTop - padBottom);
  const scale = Math.min(availW / preview.width, availH / preview.height);
  const drawW = Math.round(preview.width * scale);
  const drawH = Math.round(preview.height * scale);
  const dx = Math.round((w - drawW) / 2);
  const dy = Math.round(padTop + (availH - drawH) / 2);

  const vals = [];
  const step = Math.max(1, Math.floor(preview.intensity.length / 8192));
  for (let i = 0; i < preview.intensity.length; i += step) {
    const v = preview.intensity[i];
    if (Number.isFinite(v)) vals.push(v);
  }
  vals.sort((a, b) => a - b);
  const lo = percentileSorted(vals, 1);
  const hi = Math.max(lo + 1e-6, percentileSorted(vals, 99.5));

  const off = document.createElement("canvas");
  off.width = preview.width;
  off.height = preview.height;
  const octx = off.getContext("2d");
  const img = octx.createImageData(preview.width, preview.height);
  for (let i = 0; i < preview.intensity.length; i++) {
    const v = preview.intensity[i];
    const norm = Number.isFinite(v) ? Math.min(1, Math.max(0, (v - lo) / (hi - lo))) : 0;
    const g = Math.round(norm * 255);
    const o = i * 4;
    img.data[o] = g;
    img.data[o + 1] = g;
    img.data[o + 2] = g;
    img.data[o + 3] = 255;
  }
  octx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, dx, dy, drawW, drawH);

  ctx.strokeStyle = pal.border;
  ctx.strokeRect(dx + 0.5, dy + 0.5, drawW - 1, drawH - 1);

  ctx.fillStyle = pal.text;
  ctx.font = "600 13px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(`Intensity preview (${preview.width}×${preview.height})`, padSide, 22);
  return { dx, dy, scale, iw: preview.width, ih: preview.height };
}

export function renderPhasorPlot(canvas, analysis) {
  const { ctx, w, h } = sizeCanvas(canvas);
  const pal = readThemePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const narrow = w < 460;
  const padL = narrow ? 42 : 54;
  const padR = 18;
  const padT = narrow ? 46 : 34;
  const padB = 42;

  const gMin = -0.05;
  const gMax = 1.08;
  const sMin = -0.04;
  const sMax = 0.62;
  const gSpan = gMax - gMin;
  const sSpan = sMax - sMin;

  const availW = Math.max(120, w - padL - padR);
  const availH = Math.max(100, h - padT - padB);
  const pxPerUnit = Math.min(availW / gSpan, availH / sSpan);
  const plotW = gSpan * pxPerUnit;
  const plotH = sSpan * pxPerUnit;
  const x0 = Math.round(padL + (availW - plotW) / 2);
  const y0 = Math.round(padT + (availH - plotH) / 2);

  const toX = (gv) => x0 + (gv - gMin) * pxPerUnit;
  const toY = (sv) => y0 + (sMax - sv) * pxPerUnit;

  ctx.fillStyle = pal.surface;
  ctx.fillRect(x0, y0, plotW, plotH);

  // Subtle gridlines
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.globalAlpha = 0.35;
  for (let gt = 0; gt <= 1.001; gt += 0.2) {
    const px = Math.round(toX(gt)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(px, y0);
    ctx.lineTo(px, y0 + plotH);
    ctx.stroke();
  }
  for (let st = 0; st <= 0.601; st += 0.1) {
    const py = Math.round(toY(st)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x0, py);
    ctx.lineTo(x0 + plotW, py);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // 2D log-density phasor histogram
  const nBinsX = 160;
  const nBinsY = Math.round((nBinsX * sSpan) / gSpan);
  const hist = new Uint32Array(nBinsX * nBinsY);
  let maxCount = 0;
  for (let i = 0; i < analysis.g.length; i++) {
    if (!analysis.validMask[i]) continue;
    const gv = analysis.g[i];
    const sv = analysis.s[i];
    if (!Number.isFinite(gv) || !Number.isFinite(sv)) continue;
    const bx = Math.floor(((gv - gMin) / gSpan) * nBinsX);
    const by = Math.floor(((sMax - sv) / sSpan) * nBinsY);
    if (bx >= 0 && bx < nBinsX && by >= 0 && by < nBinsY) {
      const idx = by * nBinsX + bx;
      const c = ++hist[idx];
      if (c > maxCount) maxCount = c;
    }
  }
  if (maxCount > 0) {
    const off = document.createElement("canvas");
    off.width = nBinsX;
    off.height = nBinsY;
    const octx = off.getContext("2d");
    const img = octx.createImageData(nBinsX, nBinsY);
    const logMax = Math.log1p(maxCount);
    for (let i = 0; i < hist.length; i++) {
      const c = hist[i];
      if (c === 0) continue;
      const t = Math.log1p(c) / logMax;
      const [r, gCol, b] = infernoColor(t);
      const o = i * 4;
      img.data[o] = r;
      img.data[o + 1] = gCol;
      img.data[o + 2] = b;
      img.data[o + 3] = 235;
    }
    octx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, x0, y0, plotW, plotH);
  }

  // Universal semicircle
  ctx.strokeStyle = pal.text;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  for (let i = 0; i <= 180; i++) {
    const th = (Math.PI * i) / 180;
    const gx = 0.5 + 0.5 * Math.cos(th);
    const sy = 0.5 * Math.sin(th);
    const px = toX(gx);
    const py = toY(sy);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();

  // Lifetime ticks on the universal semicircle
  const freq = analysis.summary.frequencyMhz;
  const hOrder = analysis.summary.harmonic;
  ctx.fillStyle = pal.muted;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  for (const tau of [0.5, 1, 2, 3, 4, 6]) {
    const pt = phasorFromLifetime(tau, freq, hOrder);
    const px = toX(pt.g);
    const py = toY(pt.s);
    ctx.beginPath();
    ctx.arc(px, py, 2.8, 0, 2 * Math.PI);
    ctx.fill();
    const dxOut = (pt.g - 0.5) * 2;
    const dyOut = pt.s * 2;
    ctx.fillText(`${tau} ns`, px + dxOut * 14, py - dyOut * 11 + 3);
  }

  // Optional FRET quenching trajectory
  if (analysis.fretTrajectory) {
    const ft = analysis.fretTrajectory;
    ctx.strokeStyle = "#22d3ee";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < ft.g.length; i += 5) {
      const px = toX(ft.g[i]);
      const py = toY(ft.s[i]);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.lineTo(toX(ft.g[ft.g.length - 1]), toY(ft.s[ft.s.length - 1]));
    ctx.stroke();

    // Donor & Background markers
    ctx.fillStyle = "#4ade80";
    ctx.beginPath();
    ctx.arc(toX(ft.inputDonorG), toY(ft.inputDonorS), 4.5, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = "#facc15";
    ctx.beginPath();
    ctx.arc(toX(ft.backgroundG), toY(ft.backgroundS), 4, 0, 2 * Math.PI);
    ctx.fill();
  }

  // Interactive Phasor-ROI Cursors
  const cursorColors = ["#0ea5e9", "#f59e0b"];
  for (let i = 0; i < analysis.summary.cursors.length; i++) {
    const c = analysis.summary.cursors[i];
    const cx = toX(c.centerG);
    const cy = toY(c.centerS);
    const cr = c.radius * pxPerUnit;
    ctx.strokeStyle = cursorColors[i % cursorColors.length];
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, cr, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.fillStyle = cursorColors[i % cursorColors.length];
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(`C${i + 1}`, cx + cr + 4, cy + 4);
  }

  // Frame and axis ticks
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(x0 + 0.5, y0 + 0.5, plotW, plotH);

  ctx.fillStyle = pal.muted;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  for (let gt = 0; gt <= 1.001; gt += 0.2) {
    ctx.fillText(gt.toFixed(1), toX(gt), y0 + plotH + 15);
  }
  ctx.fillText(`g (h=${hOrder}, ${freq} MHz)`, x0 + plotW / 2, y0 + plotH + 32);

  ctx.textAlign = "right";
  for (let st = 0; st <= 0.601; st += 0.2) {
    ctx.fillText(st.toFixed(1), x0 - 6, toY(st) + 4);
  }
  ctx.save();
  ctx.translate(14, y0 + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = "center";
  ctx.fillText("s", 0, 0);
  ctx.restore();

  // Header & compact legend (two rows on narrow phone viewports)
  ctx.fillStyle = pal.text;
  ctx.font = "600 13px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  const calTag = analysis.summary.calibrated ? "calibrated" : "uncalibrated";
  ctx.fillText(`Phasor plot (${calTag}, n=${analysis.summary.qc.validPixels.toLocaleString()})`, x0, 20);

  ctx.font = "11px Inter, system-ui, sans-serif";
  const legY = narrow ? 36 : 20;
  const legX = narrow ? x0 : x0 + plotW;
  ctx.textAlign = narrow ? "left" : "right";
  const legText = analysis.fretTrajectory
    ? "Cyan: C1 · Amber: C2 · Line: FRET"
    : "Cyan: C1 · Amber: C2 (click to move)";
  ctx.fillStyle = pal.muted;
  ctx.fillText(legText, legX, legY);

  return { x0, y0, plotW, plotH, gMin, sMax, pxPerUnit };
}

export function renderSpatialMap(canvas, analysis, mapKey) {
  const { ctx, w, h } = sizeCanvas(canvas);
  const pal = readThemePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const isCursorOverlay = mapKey === "cursors";
  const padTop = 34;
  const padSide = 16;
  const padBottom = isCursorOverlay ? 24 : 44;
  const availW = Math.max(64, w - 2 * padSide);
  const availH = Math.max(64, h - padTop - padBottom);
  const scale = Math.min(availW / analysis.width, availH / analysis.height);
  const drawW = Math.round(analysis.width * scale);
  const drawH = Math.round(analysis.height * scale);
  const dx = Math.round((w - drawW) / 2);
  const dy = Math.round(padTop + (availH - drawH) / 2);

  // Intensity normalization for brightness modulation / grayscale backdrop
  const intenSample = [];
  const step = Math.max(1, Math.floor(analysis.intensity.length / 8192));
  for (let i = 0; i < analysis.intensity.length; i += step) {
    const v = analysis.intensity[i];
    if (Number.isFinite(v)) intenSample.push(v);
  }
  intenSample.sort((a, b) => a - b);
  const iLo = percentileSorted(intenSample, 1);
  const iHi = Math.max(iLo + 1e-6, percentileSorted(intenSample, 99.5));

  const off = document.createElement("canvas");
  off.width = analysis.width;
  off.height = analysis.height;
  const octx = off.getContext("2d");
  const img = octx.createImageData(analysis.width, analysis.height);

  let title = "Cursor back-projection";
  let vMin = 0;
  let vMax = 4;
  let unit = "ns";

  if (isCursorOverlay) {
    for (let i = 0; i < analysis.intensity.length; i++) {
      const iv = analysis.intensity[i];
      const lum = Number.isFinite(iv) ? Math.min(1, Math.max(0, (iv - iLo) / (iHi - iLo))) : 0;
      const gByte = Math.round(lum * 220);
      const bit = analysis.cursorMask[i];
      const o = i * 4;
      if (bit === 1) {
        img.data[o] = Math.round(14 * 0.72 + gByte * 0.28);
        img.data[o + 1] = Math.round(165 * 0.72 + gByte * 0.28);
        img.data[o + 2] = Math.round(233 * 0.72 + gByte * 0.28);
      } else if (bit === 2) {
        img.data[o] = Math.round(245 * 0.72 + gByte * 0.28);
        img.data[o + 1] = Math.round(158 * 0.72 + gByte * 0.28);
        img.data[o + 2] = Math.round(11 * 0.72 + gByte * 0.28);
      } else if (bit === 3) {
        img.data[o] = Math.round(217 * 0.78 + gByte * 0.22);
        img.data[o + 1] = Math.round(70 * 0.78 + gByte * 0.22);
        img.data[o + 2] = Math.round(239 * 0.78 + gByte * 0.22);
      } else {
        img.data[o] = gByte;
        img.data[o + 1] = gByte;
        img.data[o + 2] = gByte;
      }
      img.data[o + 3] = 255;
    }
  } else {
    let arr = analysis.tauPhi;
    if (mapKey === "tau_mod") {
      arr = analysis.tauMod;
      title = "Modulation lifetime τ_m (ns)";
    } else if (mapKey === "tau_norm") {
      arr = analysis.tauNorm;
      title = "Normal lifetime τ_N (ns)";
    } else if (mapKey === "fret" && analysis.fretEfficiency) {
      arr = analysis.fretEfficiency;
      title = "FRET efficiency E (%)";
      unit = "%";
    } else {
      title = "Phase lifetime τ_φ (ns)";
    }

    const mult = unit === "%" ? 100 : 1;
    const validVals = [];
    for (let i = 0; i < arr.length; i += Math.max(1, Math.floor(arr.length / 8192))) {
      const v = arr[i];
      if (analysis.validMask[i] && Number.isFinite(v)) validVals.push(v * mult);
    }
    validVals.sort((a, b) => a - b);
    vMin = unit === "%" ? 0 : Math.max(0, percentileSorted(validVals, 5));
    vMax = unit === "%"
      ? Math.max(40, Math.min(100, percentileSorted(validVals, 98)))
      : Math.max(vMin + 0.2, percentileSorted(validVals, 95));

    for (let i = 0; i < arr.length; i++) {
      const o = i * 4;
      const v = arr[i];
      if (!analysis.validMask[i] || !Number.isFinite(v)) {
        const iv = analysis.intensity[i];
        const lum = Number.isFinite(iv) ? Math.min(1, Math.max(0, (iv - iLo) / (iHi - iLo))) : 0;
        const bgByte = Math.round(lum * 50);
        img.data[o] = bgByte;
        img.data[o + 1] = bgByte;
        img.data[o + 2] = bgByte;
        img.data[o + 3] = 255;
      } else {
        const norm = (v * mult - vMin) / (vMax - vMin);
        const [r, gCol, b] = turboColor(norm);
        img.data[o] = r;
        img.data[o + 1] = gCol;
        img.data[o + 2] = b;
        img.data[o + 3] = 255;
      }
    }
  }

  octx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, dx, dy, drawW, drawH);
  ctx.strokeStyle = pal.border;
  ctx.strokeRect(dx + 0.5, dy + 0.5, drawW - 1, drawH - 1);

  ctx.fillStyle = pal.text;
  ctx.font = "600 13px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(title, padSide, 22);

  if (isCursorOverlay) {
    ctx.fillStyle = pal.muted;
    ctx.font = "11px Inter, system-ui, sans-serif";
    ctx.fillText(
      `Cyan: C1 (${analysis.summary.cursors[0]?.pixelCount ?? 0} px) · Amber: C2 (${analysis.summary.cursors[1]?.pixelCount ?? 0} px) · Magenta: overlap (${analysis.summary.cursorOverlapCount})`,
      padSide,
      dy + drawH + 16,
    );
  } else {
    const barW = Math.min(drawW, 240);
    const barH = 10;
    const bx = Math.round(dx + (drawW - barW) / 2);
    const by = dy + drawH + 12;
    for (let x = 0; x < barW; x++) {
      const [r, gCol, b] = turboColor(x / Math.max(1, barW - 1));
      ctx.fillStyle = `rgb(${r},${gCol},${b})`;
      ctx.fillRect(bx + x, by, 1, barH);
    }
    ctx.strokeStyle = pal.border;
    ctx.strokeRect(bx + 0.5, by + 0.5, barW - 1, barH - 1);
    ctx.fillStyle = pal.muted;
    ctx.font = "11px Inter, system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(`${vMin.toFixed(unit === "%" ? 0 : 2)} ${unit}`, bx, by + barH + 13);
    ctx.textAlign = "right";
    ctx.fillText(`${vMax.toFixed(unit === "%" ? 0 : 2)} ${unit}`, bx + barW, by + barH + 13);
  }

  return { dx, dy, scale, iw: analysis.width, ih: analysis.height };
}

function fmt(v, digits = 4) {
  return v != null && Number.isFinite(v) ? v.toFixed(digits) : "—";
}

function fmtPct(v, digits = 1) {
  return v != null && Number.isFinite(v) ? `${(v * 100).toFixed(digits)}%` : "—";
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderMetricsReport(container, analysis) {
  const s = analysis.summary;
  const w = s.whole;
  const calLine = s.calibration
    ? `IRF calibrated (ref τ=${fmt(s.calibration.refPhotons ? (s.calibration.theoryS / (s.calibration.theoryG * 2 * Math.PI * s.harmonic * s.frequencyMhz * 1e-3)) : null, 2)} ns, Δφ=${fmt(s.calibration.phaseShiftDeg, 2)}°, M=${fmt(s.calibration.modFactor, 4)})`
    : s.calibrated
      ? "Pre-referenced SimFCS phasor (already calibrated)"
      : "Uncalibrated TCSPC (no IRF reference supplied)";

  const warnHtml = s.warnings.length
    ? `<h3>Quality warnings</h3><ul>${s.warnings.map((msg) => `<li>${escapeHtml(msg)}</li>`).join("")}</ul>`
    : "";

  const fretRows = s.fret.enabled
    ? `<tr><td>FRET donor lifetime τ_D</td><td>${fmt(s.fret.donorLifetimeNs, 4)} ns</td><td>f_fret=${fmt(s.fret.donorFretting, 2)}, f_bg=${fmt(s.fret.donorBackground, 2)}</td></tr>
       <tr><td>FRET efficiency E (mapped)</td><td>${fmtPct(w.fretEfficiency?.median, 1)}</td><td>IQR ${fmtPct(w.fretEfficiency?.q25, 1)}–${fmtPct(w.fretEfficiency?.q75, 1)} (${s.fret.mappedPixels.toLocaleString()} / ${s.qc.validPixels.toLocaleString()} px, max dist ${fmt(s.fret.maxDist, 3)})</td></tr>`
    : "";

  const cursorRows = s.cursors
    .map(
      (c) => `<tr>
        <td>${escapeHtml(c.label)} (${fmt(c.centerG, 2)}, ${fmt(c.centerS, 2)}, r=${fmt(c.radius, 2)})</td>
        <td>${c.pixelCount.toLocaleString()} (${fmtPct(c.validFraction, 1)})</td>
        <td>${fmt(c.tauPhiNs.median, 4)} ns</td>
        <td>${fmt(c.tauModNs.median, 4)} ns</td>
        <td>${s.fret.enabled ? `${fmtPct(c.fretEfficiency?.median, 1)} (IQR ${fmtPct(c.fretEfficiency?.q25, 1)}–${fmtPct(c.fretEfficiency?.q75, 1)})` : "—"}</td>
      </tr>`,
    )
    .join("");

  container.innerHTML = `
    <h3>FLIM Phasor Summary</h3>
    <p>${s.width}×${s.height}${s.bins ? ` × ${s.bins} bins` : ""} · ${s.frequencyMhz} MHz · harmonic ${s.harmonic} · median ${s.medianSize}×${s.medianSize} ×${s.medianRepeat} · ${escapeHtml(calLine)}</p>
    <table>
      <thead><tr><th>Metric</th><th>Value</th><th>Distribution / QC</th></tr></thead>
      <tbody>
        <tr><td>Valid pixels (${s.intensityDefinition === "photon_sum" ? "photon sum" : "intensity"} ≥ ${s.intensityMin})</td><td>${s.qc.validPixels.toLocaleString()}</td><td>${fmtPct(s.qc.validPixels / s.qc.totalPixels, 1)} of ${s.qc.totalPixels.toLocaleString()} px</td></tr>
        <tr><td>Phasor g / s (median)</td><td>${fmt(w.g.median, 4)} / ${fmt(w.s.median, 4)}</td><td>g IQR ${fmt(w.g.q25, 4)}–${fmt(w.g.q75, 4)} · s IQR ${fmt(w.s.q25, 4)}–${fmt(w.s.q75, 4)}</td></tr>
        <tr><td>Phase lifetime τ_φ</td><td>${fmt(w.tauPhiNs.median, 4)} ns</td><td>IQR ${fmt(w.tauPhiNs.q25, 4)}–${fmt(w.tauPhiNs.q75, 4)} ns</td></tr>
        <tr><td>Modulation lifetime τ_m</td><td>${fmt(w.tauModNs.median, 4)} ns</td><td>IQR ${fmt(w.tauModNs.q25, 4)}–${fmt(w.tauModNs.q75, 4)} ns</td></tr>
        <tr><td>Normal lifetime τ_N</td><td>${fmt(w.tauNormNs.median, 4)} ns</td><td>IQR ${fmt(w.tauNormNs.q25, 4)}–${fmt(w.tauNormNs.q75, 4)} ns</td></tr>
        <tr><td>Heterogeneity Δτ (τ_m − τ_φ)</td><td>${fmt(w.deltaTauNs.median, 4)} ns</td><td>n=${s.qc.bothFiniteCount.toLocaleString()} finite pairs</td></tr>
        <tr><td>Outside semicircle / unit disk</td><td>${s.qc.outsideSemicircleCount.toLocaleString()} / ${s.qc.outsideUnitDiskCount.toLocaleString()}</td><td>${fmtPct(s.qc.outsideSemicircleFraction, 1)} outside semicircle · ${fmtPct(s.qc.outsideUnitDiskFraction, 1)} outside unit disk</td></tr>
        ${fretRows}
      </tbody>
    </table>
    <h3>Phasor-ROI Cursors</h3>
    <table>
      <thead><tr><th>Cursor</th><th>Pixels</th><th>τ_φ median</th><th>τ_m median</th><th>FRET E</th></tr></thead>
      <tbody>${cursorRows}</tbody>
    </table>
    ${warnHtml}
  `;
}
