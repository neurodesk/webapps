// Theme-aware Canvas 2D interactive renderers and standalone SVG exporters for fNIRS Explorer:
//   - HRF Average (event-locked HbO / HbR / HbT +/- SEM with stimulus onset and task window)
//   - Optode Montage (2D scalp head or probe layout colored by Task ΔHbO or SCI, clickable channels)
//   - Continuous Traces (multi-channel scrollable HbO/HbR or OD traces with stimulus markers)
//   - Channel QC & Metrics table inside .nd-viewer-report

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
    hbo: "#dc2626",
    hboFill: "rgba(220, 38, 38, 0.16)",
    hbr: "#2563eb",
    hbrFill: "rgba(37, 99, 235, 0.16)",
    hbt: isLight ? "#52525b" : "#a1a1aa",
    good: "#16a34a",
    warn: "#d97706",
    bad: "#9ca3af",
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

function divergingColor(val, maxAbs) {
  if (!Number.isFinite(val) || maxAbs <= 0) return "#9ca3af";
  const t = Math.max(-1, Math.min(1, val / maxAbs));
  if (t >= 0) {
    const r = Math.round(230 + (220 - 230) * t);
    const g = Math.round(230 + (38 - 230) * t);
    const b = Math.round(230 + (38 - 230) * t);
    return `rgb(${r},${g},${b})`;
  }
  const u = -t;
  const r = Math.round(230 + (37 - 230) * u);
  const g = Math.round(230 + (99 - 230) * u);
  const b = Math.round(230 + (235 - 230) * u);
  return `rgb(${r},${g},${b})`;
}

function sciColor(sci, threshold) {
  if (!Number.isFinite(sci)) return "#9ca3af";
  if (sci < threshold) return "#dc2626";
  const t = Math.max(0, Math.min(1, (sci - threshold) / Math.max(1e-6, 1 - threshold)));
  const r = Math.round(217 + (22 - 217) * t);
  const g = Math.round(119 + (163 - 119) * t);
  const b = Math.round(6 + (74 - 6) * t);
  return `rgb(${r},${g},${b})`;
}

export function renderHrfView(canvas, locationEl, run, state) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pal = themePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const cond = state.condition || run.activeCondition;
  const condData = cond ? run.hrf?.resultsByCondition?.[cond] : null;
  if (!condData || condData.nTrials === 0) {
    ctx.fillStyle = pal.muted;
    ctx.font = "14px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(
      run.summary.mbllAvailable
        ? "No in-bounds stimulus epochs available for HRF averaging."
        : "MBLL concentration conversion unavailable (unverified optode geometry).",
      w / 2,
      h / 2
    );
    locationEl.textContent = "HRF unavailable";
    return;
  }

  const target = state.hrfChannel || "grand";
  let curve = null;
  let title = "";
  if (target === "grand") {
    curve = condData.grandAverage;
    title = curve
      ? `Cortical Grand Average (${curve.channelCount} good long ch · ${cond}, n=${condData.nTrials})`
      : `Grand Average unavailable (0 good long channels · ${cond})`;
  } else {
    curve = condData.channels.find((c) => c.id === target) ?? null;
    title = curve ? `${curve.id} (${cond}, n=${condData.nTrials}, QC: ${curve.qc})` : target;
  }

  if (!curve || !curve.meanHbo) {
    ctx.fillStyle = pal.muted;
    ctx.font = "14px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(title || "Selected HRF curve unavailable.", w / 2, h / 2);
    locationEl.textContent = title;
    return;
  }

  const times = condData.timesRelSec;
  const { meanHbo, meanHbr, meanHbt, semHbo, semHbr } = curve;
  const compact = w < 480;
  const padL = compact ? 52 : 62;
  const padR = compact ? 14 : 24;
  const padT = compact ? 58 : 44;
  const padB = 46;
  const plotW = Math.max(120, w - padL - padR);
  const plotH = Math.max(100, h - padT - padB);

  const tMin = times[0];
  const tMax = times[times.length - 1];
  let yMin = 0;
  let yMax = 0;
  for (let i = 0; i < times.length; i += 1) {
    const eo = semHbo ? semHbo[i] : 0;
    const er = semHbr ? semHbr[i] : 0;
    yMax = Math.max(yMax, meanHbo[i] + eo, meanHbr[i] + er, meanHbt[i]);
    yMin = Math.min(yMin, meanHbo[i] - eo, meanHbr[i] - er, meanHbt[i]);
  }
  const span = Math.max(0.05, yMax - yMin);
  yMin -= 0.12 * span;
  yMax += 0.15 * span;

  const xOf = (t) => padL + ((t - tMin) / Math.max(1e-9, tMax - tMin)) * plotW;
  const yOf = (y) => padT + ((yMax - y) / Math.max(1e-9, yMax - yMin)) * plotH;

  // Task summary window shading
  const tw0 = Math.max(tMin, run.options.taskWindowStartSec);
  const tw1 = Math.min(tMax, run.options.taskWindowEndSec);
  if (tw1 > tw0) {
    ctx.fillStyle = pal.isLight ? "rgba(22, 163, 74, 0.08)" : "rgba(22, 163, 74, 0.12)";
    ctx.fillRect(xOf(tw0), padT, xOf(tw1) - xOf(tw0), plotH);
  }

  // Grid & axes
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(padL, padT, plotW, plotH);

  // Zero line & onset line
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(padL, yOf(0));
  ctx.lineTo(padL + plotW, yOf(0));
  ctx.stroke();
  if (tMin <= 0 && tMax >= 0) {
    ctx.beginPath();
    ctx.moveTo(xOf(0), padT);
    ctx.lineTo(xOf(0), padT + plotH);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // SEM ribbons
  const drawRibbon = (mean, sem, fill) => {
    if (!sem) return;
    ctx.fillStyle = fill;
    ctx.beginPath();
    for (let i = 0; i < times.length; i += 1) {
      const x = xOf(times[i]);
      const y = yOf(mean[i] + sem[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    for (let i = times.length - 1; i >= 0; i -= 1) {
      ctx.lineTo(xOf(times[i]), yOf(mean[i] - sem[i]));
    }
    ctx.closePath();
    ctx.fill();
  };
  drawRibbon(meanHbo, semHbo, pal.hboFill);
  drawRibbon(meanHbr, semHbr, pal.hbrFill);

  const drawCurve = (vals, color, width, dashed = false) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    if (dashed) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    for (let i = 0; i < times.length; i += 1) {
      const x = xOf(times[i]);
      const y = yOf(vals[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
  };
  drawCurve(meanHbt, pal.hbt, 1.4, true);
  drawCurve(meanHbr, pal.hbr, 2.2);
  drawCurve(meanHbo, pal.hbo, 2.4);

  // Axis ticks & labels
  ctx.fillStyle = pal.muted;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "right";
  for (let k = 0; k <= 4; k += 1) {
    const yv = yMin + ((yMax - yMin) * k) / 4;
    ctx.fillText(yv.toFixed(2), padL - 8, yOf(yv) + 4);
  }
  ctx.textAlign = "center";
  const stepSec = tMax - tMin <= 20 ? 2 : 5;
  for (let tv = Math.ceil(tMin / stepSec) * stepSec; tv <= tMax + 1e-6; tv += stepSec) {
    ctx.fillText(`${tv}s`, xOf(tv), padT + plotH + 18);
  }
  ctx.fillText("Time relative to stimulus onset (s)", padL + plotW / 2, h - 10);

  ctx.save();
  ctx.translate(16, padT + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText("Concentration change (µM)", 0, 0);
  ctx.restore();

  // Title & legend (stack cleanly on narrow viewports so they never overlap)
  ctx.fillStyle = pal.text;
  ctx.font = compact ? "600 12px Inter, system-ui, sans-serif" : "600 13px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(title, padL, 22);

  const legendItems = [
    ["HbO", pal.hbo],
    ["HbR", pal.hbr],
    ["HbT", pal.hbt],
  ];
  let lx = compact ? padL : padL + plotW - 140;
  const ly = compact ? 40 : 20;
  ctx.font = "11px Inter, system-ui, sans-serif";
  for (const [lab, col] of legendItems) {
    ctx.fillStyle = col;
    ctx.fillRect(lx, ly - 5, 12, 3);
    ctx.fillStyle = pal.text;
    ctx.fillText(lab, lx + 16, ly);
    lx += 48;
  }

  const hboStr = curve.taskMeanHbo != null ? `${curve.taskMeanHbo >= 0 ? "+" : ""}${curve.taskMeanHbo.toFixed(3)} µM` : "n/a";
  const hbrStr = curve.taskMeanHbr != null ? `${curve.taskMeanHbr >= 0 ? "+" : ""}${curve.taskMeanHbr.toFixed(3)} µM` : "n/a";
  locationEl.textContent = `${title} · Task window (${run.options.taskWindowStartSec}–${run.options.taskWindowEndSec}s): HbO ${hboStr}, HbR ${hbrStr}`;
}

export function renderMontageView(canvas, locationEl, run, state) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pal = themePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const montage = run.montage;
  if (!montage || !montage.pairs?.length) {
    ctx.fillStyle = pal.muted;
    ctx.font = "14px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("No optode coordinates available.", w / 2, h / 2);
    return [];
  }

  const metricMode = state.montageMetric || (run.summary.hrfAvailable ? "hbo" : "sci");
  const cond = state.condition || run.activeCondition;
  const condData = cond ? run.hrf?.resultsByCondition?.[cond] : null;

  const cx = w * 0.46;
  const cy = h * 0.53;
  const radius = Math.min(w * 0.36, h * 0.39);
  const px = (xy) => cx + xy[0] * radius;
  const py = (xy) => cy - xy[1] * radius;

  // Draw head outline only when landmarks provided a registered scalp head frame
  if (montage.mode === "scalp-head" && montage.headRadius) {
    const hr = montage.headRadius * radius;
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(cx, cy, hr, 0, Math.PI * 2);
    ctx.stroke();
    // Nose indicator (top)
    ctx.beginPath();
    ctx.moveTo(cx - hr * 0.1, cy - hr);
    ctx.lineTo(cx, cy - hr * 1.12);
    ctx.lineTo(cx + hr * 0.1, cy - hr);
    ctx.stroke();
    // Left / Right labels
    ctx.fillStyle = pal.muted;
    ctx.font = "11px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("L", cx - hr - 14, cy + 4);
    ctx.fillText("R", cx + hr + 14, cy + 4);
  }

  // Compute symmetric HbO color scale over good long channels
  let maxAbsHbo = 0.05;
  if (metricMode === "hbo" && condData) {
    for (const ch of condData.channels) {
      if (!ch.isShort && ch.qc === "good" && Number.isFinite(ch.taskMeanHbo)) {
        maxAbsHbo = Math.max(maxAbsHbo, Math.abs(ch.taskMeanHbo));
      }
    }
  }

  const hitTargets = [];
  for (let i = 0; i < montage.pairs.length; i += 1) {
    const mp = montage.pairs[i];
    const ch = run.channels[i];
    const hrfCh = condData?.channels?.[i] ?? null;
    const x1 = px(mp.srcXy);
    const y1 = py(mp.srcXy);
    const x2 = px(mp.detXy);
    const y2 = py(mp.detXy);
    const mx = px(mp.midXy);
    const my = py(mp.midXy);

    const isSelected = state.hrfChannel === ch.id;
    let color = pal.bad;
    if (metricMode === "sci") {
      color = sciColor(ch.sci, run.options.sciThreshold);
    } else if (ch.isShort) {
      color = pal.muted;
    } else if (ch.qcStatus === "good" && hrfCh?.taskMeanHbo != null) {
      color = divergingColor(hrfCh.taskMeanHbo, maxAbsHbo);
    }

    ctx.strokeStyle = color;
    ctx.lineWidth = isSelected ? 4.5 : ch.isShort ? 1.5 : 3.2;
    if (ch.isShort || ch.qcStatus === "bad") ctx.setLineDash([4, 3]);
    else if (ch.qcStatus === "unchecked") ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Midpoint node
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(mx, my, isSelected ? 6 : ch.isShort ? 3 : 4.5, 0, Math.PI * 2);
    ctx.fill();
    if (isSelected) {
      ctx.strokeStyle = pal.text;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    hitTargets.push({ id: ch.id, x: mx, y: my, ch, hrfCh });
  }

  // Draw sources (small red triangles) and detectors (small blue squares)
  ctx.fillStyle = "#ef4444";
  for (const s of montage.sources) {
    const sx = px(s.xy);
    const sy = py(s.xy);
    ctx.beginPath();
    ctx.moveTo(sx, sy - 4);
    ctx.lineTo(sx - 3.5, sy + 3);
    ctx.lineTo(sx + 3.5, sy + 3);
    ctx.closePath();
    ctx.fill();
  }
  ctx.fillStyle = "#3b82f6";
  for (const d of montage.detectors) {
    const dx = px(d.xy);
    const dy = py(d.xy);
    ctx.fillRect(dx - 3, dy - 3, 6, 6);
  }

  // Title & colorbar
  ctx.fillStyle = pal.text;
  ctx.font = "600 13px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  const frameLabel = montage.mode === "scalp-head" ? "Scalp Montage" : "2D Probe Layout";
  const metricLabel = metricMode === "hbo" && cond ? `Task ΔHbO (${cond})` : "Scalp Coupling Index (SCI)";
  ctx.fillText(`${frameLabel} · ${metricLabel}`, 18, 24);

  const barX = w - 58;
  const barY = 58;
  const barH = Math.max(100, h - 130);
  const barW = 14;
  for (let row = 0; row < barH; row += 1) {
    const frac = 1 - row / Math.max(1, barH - 1);
    ctx.fillStyle =
      metricMode === "hbo"
        ? divergingColor((frac * 2 - 1) * maxAbsHbo, maxAbsHbo)
        : sciColor(frac, run.options.sciThreshold);
    ctx.fillRect(barX, barY + row, barW, 1.5);
  }
  ctx.strokeStyle = pal.border;
  ctx.strokeRect(barX, barY, barW, barH);
  ctx.fillStyle = pal.muted;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  if (metricMode === "hbo") {
    ctx.fillText(`+${maxAbsHbo.toFixed(2)}`, barX + 18, barY + 8);
    ctx.fillText("0.00", barX + 18, barY + barH / 2 + 4);
    ctx.fillText(`-${maxAbsHbo.toFixed(2)}`, barX + 18, barY + barH);
    ctx.fillText("µM", barX, barY - 8);
  } else {
    ctx.fillText("1.0", barX + 18, barY + 8);
    ctx.fillText(run.options.sciThreshold.toFixed(2), barX + 18, barY + barH * (1 - run.options.sciThreshold) + 4);
    ctx.fillText("0.0", barX + 18, barY + barH);
    ctx.fillText("SCI", barX, barY - 8);
  }

  locationEl.textContent = `${frameLabel} · ${run.summary.goodLongPairs}/${run.summary.longPairs} good long pairs, ${run.summary.shortPairs} short pairs · Click a channel to inspect HRF`;
  return hitTargets;
}

export function renderTracesView(canvas, locationEl, run, state) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pal = themePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const traces = run.traces;
  if (!traces || !traces.nSamples) {
    ctx.fillStyle = pal.muted;
    ctx.font = "14px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("No continuous traces loaded.", w / 2, h / 2);
    return;
  }

  const fs = traces.sfreq;
  const t0 = traces.t0Sec;
  const winSec = state.traceWindowSec || 60;
  const offsetSec = Math.max(0, Math.min(Math.max(0, traces.durationSec - winSec), state.traceOffsetSec || 0));
  const iStart = Math.max(0, Math.floor(offsetSec * fs));
  const iEnd = Math.min(traces.nSamples - 1, Math.ceil((offsetSec + winSec) * fs));

  const perPage = 8;
  const page = Math.max(0, state.tracePage || 0);
  const chStart = page * perPage;
  const chEnd = Math.min(traces.channels.length, chStart + perPage);
  const visible = traces.channels.slice(chStart, chEnd);

  const padL = 78;
  const padR = 16;
  const padT = 32;
  const padB = 34;
  const plotW = Math.max(120, w - padL - padR);
  const plotH = Math.max(100, h - padT - padB);
  const rowH = plotH / Math.max(1, visible.length);

  // Draw stimulus event markers
  for (const ev of run.events || []) {
    const rel = ev.onsetSec - t0;
    if (rel < offsetSec || rel > offsetSec + winSec) continue;
    const x = padL + ((rel - offsetSec) / winSec) * plotW;
    ctx.strokeStyle = pal.isLight ? "rgba(22, 163, 74, 0.45)" : "rgba(74, 222, 128, 0.38)";
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  const isHaemo = traces.mode === "haemo";
  const unitScale = isHaemo ? 1.0 : 0.1;

  for (let r = 0; r < visible.length; r += 1) {
    const item = visible[r];
    const yc = padT + (r + 0.5) * rowH;

    // Channel label
    ctx.fillStyle = item.qc === "bad" ? pal.bad : pal.text;
    ctx.font = "11px Inter, system-ui, sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(item.id + (item.isShort ? " (S)" : ""), padL - 8, yc + 4);

    // Baseline
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(padL, yc);
    ctx.lineTo(padL + plotW, yc);
    ctx.stroke();

    // Auto-scale per-row for clean inspection
    let maxAbs = unitScale;
    for (let i = iStart; i <= iEnd; i += 1) {
      maxAbs = Math.max(maxAbs, Math.abs(item.seriesA[i]), Math.abs(item.seriesB[i]));
    }
    const yScale = (rowH * 0.4) / maxAbs;

    const plotSeries = (arr, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      const step = Math.max(1, Math.floor((iEnd - iStart) / plotW));
      for (let i = iStart; i <= iEnd; i += step) {
        const x = padL + ((i / fs - offsetSec) / winSec) * plotW;
        const y = yc - arr[i] * yScale;
        if (i === iStart) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };
    plotSeries(item.seriesB, isHaemo ? pal.hbr : "#6366f1");
    plotSeries(item.seriesA, isHaemo ? pal.hbo : "#f97316");
  }

  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(padL, padT, plotW, plotH);

  ctx.fillStyle = pal.muted;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  for (let k = 0; k <= 4; k += 1) {
    const tVal = offsetSec + (winSec * k) / 4;
    ctx.fillText(`${tVal.toFixed(0)}s`, padL + (plotW * k) / 4, padT + plotH + 16);
  }
  ctx.textAlign = "left";
  ctx.fillStyle = pal.text;
  const compact = w < 480;
  ctx.font = compact ? "600 11px Inter, system-ui, sans-serif" : "600 12px Inter, system-ui, sans-serif";
  ctx.fillText(
    compact
      ? isHaemo
        ? `Hemoglobin (HbO/HbR · Ch ${chStart + 1}–${chEnd}/${traces.channels.length})`
        : `OD Preview (λ1/λ2 · Ch ${chStart + 1}–${chEnd}/${traces.channels.length})`
      : isHaemo
        ? `Filtered Hemoglobin Traces (HbO red / HbR blue · channels ${chStart + 1}–${chEnd} of ${traces.channels.length})`
        : `Optical Density Preview (λ1 orange / λ2 indigo · channels ${chStart + 1}–${chEnd} of ${traces.channels.length})`,
    padL,
    20
  );

  locationEl.textContent = `${offsetSec.toFixed(1)}–${Math.min(traces.durationSec, offsetSec + winSec).toFixed(1)} s of ${traces.durationSec.toFixed(1)} s · ${fs.toFixed(2)} Hz`;
}

export function renderMetricsReport(container, run, state) {
  container.replaceChildren();
  const cond = state.condition || run.activeCondition;
  const condData = cond ? run.hrf?.resultsByCondition?.[cond] : null;
  const s = run.summary;

  const heading = document.createElement("h3");
  heading.textContent = `fNIRS Summary · ${s.goodPairs}/${s.totalPairs} good pairs (${s.shortPairs} short, ${s.longPairs} long)`;
  container.append(heading);

  const meta = document.createElement("p");
  meta.textContent =
    `${s.sfreq.toFixed(2)} Hz · ${s.durationSec.toFixed(1)} s · λ=${s.wavelengthsNm.map((w) => w.toFixed(0)).join("/")} nm` +
    (s.medianSci != null ? ` · Median SCI ${s.medianSci.toFixed(3)}` : "") +
    (cond ? ` · Condition: ${cond} (n=${condData?.nTrials ?? 0}) · Per-channel t-stats are descriptive and uncorrected` : "");
  container.append(meta);

  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  for (const col of [
    "Channel",
    "Type",
    "Dist (mm)",
    "SCI",
    "QC",
    "Mean HbO (µM)",
    "Mean HbR (µM)",
    "Peak HbO",
    "t-stat (uncorr.)",
  ]) {
    const th = document.createElement("th");
    th.textContent = col;
    hr.append(th);
  }
  thead.append(hr);
  table.append(thead);

  const tbody = document.createElement("tbody");
  for (let i = 0; i < run.channels.length; i += 1) {
    const ch = run.channels[i];
    const hrfCh = condData?.channels?.[i] ?? null;
    const tr = document.createElement("tr");
    const cells = [
      ch.id,
      ch.isShort ? "Short" : "Long",
      ch.distanceMm.toFixed(1),
      Number.isFinite(ch.sci) ? ch.sci.toFixed(3) : "n/a",
      ch.qcStatus,
      hrfCh?.taskMeanHbo != null ? `${hrfCh.taskMeanHbo >= 0 ? "+" : ""}${hrfCh.taskMeanHbo.toFixed(3)}` : "—",
      hrfCh?.taskMeanHbr != null ? `${hrfCh.taskMeanHbr >= 0 ? "+" : ""}${hrfCh.taskMeanHbr.toFixed(3)}` : "—",
      hrfCh?.peakHbo != null ? `${hrfCh.peakHbo >= 0 ? "+" : ""}${hrfCh.peakHbo.toFixed(3)}` : "—",
      hrfCh?.tStatHbo != null ? hrfCh.tStatHbo.toFixed(2) : "—",
    ];
    for (const val of cells) {
      const td = document.createElement("td");
      td.textContent = val;
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  container.append(table);
}

// Standalone SVG builders for downloadable report artifacts (runs cleanly inside Web Worker with no DOM)
function escXml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildHrfSvg(result) {
  const cond = result.activeCondition;
  const condData = cond ? result.hrf?.resultsByCondition?.[cond] : null;
  if (!condData || condData.nTrials === 0) return null;
  const ga = condData.grandAverage;
  const topCh = condData.channels
    .filter((c) => !c.isShort && c.qc === "good" && c.taskMeanHbo != null)
    .sort((a, b) => b.taskMeanHbo - a.taskMeanHbo)[0];
  const curve = topCh || ga;
  if (!curve || !curve.meanHbo) return null;

  const w = 720;
  const h = 420;
  const padL = 68;
  const padR = 26;
  const padT = 48;
  const padB = 50;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const times = condData.timesRelSec;
  const tMin = times[0];
  const tMax = times[times.length - 1];

  let yMin = 0;
  let yMax = 0;
  for (let i = 0; i < times.length; i += 1) {
    yMax = Math.max(yMax, curve.meanHbo[i], curve.meanHbr[i], curve.meanHbt[i]);
    yMin = Math.min(yMin, curve.meanHbo[i], curve.meanHbr[i], curve.meanHbt[i]);
  }
  const span = Math.max(0.05, yMax - yMin);
  yMin -= 0.15 * span;
  yMax += 0.15 * span;
  const xOf = (t) => padL + ((t - tMin) / Math.max(1e-9, tMax - tMin)) * plotW;
  const yOf = (y) => padT + ((yMax - y) / Math.max(1e-9, yMax - yMin)) * plotH;
  const poly = (arr) => times.map((t, i) => `${xOf(t).toFixed(1)},${yOf(arr[i]).toFixed(1)}`).join(" ");

  const label = topCh ? `${topCh.id} (${cond}, n=${condData.nTrials})` : `Grand Average (${cond}, n=${condData.nTrials})`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`,
    `<rect width="${w}" height="${h}" fill="#ffffff"/>`,
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="none" stroke="#d4d4d8"/>`,
    `<line x1="${padL}" y1="${yOf(0).toFixed(1)}" x2="${padL + plotW}" y2="${yOf(0).toFixed(1)}" stroke="#a1a1aa" stroke-dasharray="4 4"/>`,
    `<line x1="${xOf(0).toFixed(1)}" y1="${padT}" x2="${xOf(0).toFixed(1)}" y2="${padT + plotH}" stroke="#a1a1aa" stroke-dasharray="4 4"/>`,
    `<polyline fill="none" stroke="#71717a" stroke-width="1.5" stroke-dasharray="5 4" points="${poly(curve.meanHbt)}"/>`,
    `<polyline fill="none" stroke="#2563eb" stroke-width="2.2" points="${poly(curve.meanHbr)}"/>`,
    `<polyline fill="none" stroke="#dc2626" stroke-width="2.5" points="${poly(curve.meanHbo)}"/>`,
    `<text x="${padL}" y="28" font-family="Inter,sans-serif" font-size="14" font-weight="600" fill="#18181b">${escXml(label)}</text>`,
    `<text x="${padL + plotW / 2}" y="${h - 14}" text-anchor="middle" font-family="Inter,sans-serif" font-size="12" fill="#52525b">Time relative to stimulus onset (s)</text>`,
    `<text x="18" y="${padT + plotH / 2}" text-anchor="middle" transform="rotate(-90 18 ${padT + plotH / 2})" font-family="Inter,sans-serif" font-size="12" fill="#52525b">Concentration change (µM)</text>`,
    `</svg>`,
  ].join("\n");
}

export function buildMontageSvg(result) {
  const w = 640;
  const h = 480;
  const cx = w * 0.48;
  const cy = h * 0.53;
  const radius = 175;
  const px = (xy) => cx + xy[0] * radius;
  const py = (xy) => cy - xy[1] * radius;
  const cond = result.activeCondition;
  const condData = cond ? result.hrf?.resultsByCondition?.[cond] : null;
  const useHbo = Boolean(condData && condData.nTrials > 0);

  let maxAbs = 0.05;
  if (useHbo) {
    for (const ch of condData.channels) {
      if (!ch.isShort && ch.qc === "good" && Number.isFinite(ch.taskMeanHbo)) {
        maxAbs = Math.max(maxAbs, Math.abs(ch.taskMeanHbo));
      }
    }
  }

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`,
    `<rect width="${w}" height="${h}" fill="#ffffff"/>`,
  ];
  if (result.montage.mode === "scalp-head" && result.montage.headRadius) {
    const hr = result.montage.headRadius * radius;
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${hr.toFixed(1)}" fill="none" stroke="#a1a1aa" stroke-width="1.5"/>`);
    parts.push(
      `<polyline fill="none" stroke="#a1a1aa" stroke-width="1.5" points="${(cx - hr * 0.1).toFixed(1)},${(cy - hr).toFixed(1)} ${cx.toFixed(1)},${(cy - hr * 1.12).toFixed(1)} ${(cx + hr * 0.1).toFixed(1)},${(cy - hr).toFixed(1)}"/>`
    );
  }
  for (let i = 0; i < result.montage.pairs.length; i += 1) {
    const mp = result.montage.pairs[i];
    const ch = result.channels[i];
    const hrfCh = condData?.channels?.[i] ?? null;
    let color = "#9ca3af";
    if (!useHbo) color = sciColor(ch.sci, result.options.sciThreshold);
    else if (!ch.isShort && ch.qcStatus === "good" && hrfCh?.taskMeanHbo != null) {
      color = divergingColor(hrfCh.taskMeanHbo, maxAbs);
    }
    const dash = ch.isShort || ch.qcStatus !== "good" ? ' stroke-dasharray="4 3"' : "";
    parts.push(
      `<line x1="${px(mp.srcXy).toFixed(1)}" y1="${py(mp.srcXy).toFixed(1)}" x2="${px(mp.detXy).toFixed(1)}" y2="${py(mp.detXy).toFixed(1)}" stroke="${color}" stroke-width="${ch.isShort ? 1.5 : 3}"${dash}/>`
    );
    parts.push(`<circle cx="${px(mp.midXy).toFixed(1)}" cy="${py(mp.midXy).toFixed(1)}" r="${ch.isShort ? 3 : 4.2}" fill="${color}"/>`);
  }
  const title = `${result.montage.mode === "scalp-head" ? "Scalp Montage" : "2D Probe Layout"} · ${useHbo ? `Task ΔHbO (${cond})` : "Scalp Coupling Index"}`;
  parts.push(`<text x="20" y="28" font-family="Inter,sans-serif" font-size="14" font-weight="600" fill="#18181b">${escXml(title)}</text>`);
  parts.push("</svg>");
  return parts.join("\n");
}
