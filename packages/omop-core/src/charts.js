import { readGenomicsPalette, setCanvasHitRegions } from '@neurodesk/genomics-core/plots';

function setupCanvas(canvas, height) {
  const rect = canvas.getBoundingClientRect();
  const cssWidth = Math.max(320, Math.round(rect.width || 720));
  const cssHeight = Math.max(220, height);
  const view = canvas.ownerDocument?.defaultView ?? globalThis;
  const dpr = Math.min(view.devicePixelRatio || 1, 2);
  canvas.width = Math.round(cssWidth * dpr);
  canvas.height = Math.round(cssHeight * dpr);
  if (canvas.style) canvas.style.height = `${cssHeight}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width: cssWidth, height: cssHeight };
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function measureTextWidth(ctx, text) {
  if (typeof ctx?.measureText === 'function') {
    const w = ctx.measureText(text)?.width;
    if (Number.isFinite(w)) return w;
  }
  return String(text ?? '').length * 6.5;
}

function truncateToWidth(ctx, text, maxPx) {
  const s = String(text ?? '');
  if (!s || maxPx <= 0) return '';
  if (measureTextWidth(ctx, s) <= maxPx) return s;
  const ellipsis = '…';
  const ellipsisW = measureTextWidth(ctx, ellipsis);
  if (ellipsisW >= maxPx) return ellipsis;
  let lo = 0;
  let hi = s.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measureTextWidth(ctx, s.slice(0, mid)) + ellipsisW <= maxPx) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${s.slice(0, lo).trimEnd()}${ellipsis}` : ellipsis;
}

function drawHbar(canvas, plot, palette) {
  const items = plot.items ?? [];
  const rowH = 26;
  const padTop = 38;
  const padBottom = 34;
  const { ctx, width, height } = setupCanvas(canvas, padTop + padBottom + Math.max(4, items.length) * rowH);
  const valueTexts = items.map(item => {
    const val = Number(item.value) || 0;
    return item.displayValue != null
      ? String(item.displayValue)
      : (Number.isInteger(val) ? val.toLocaleString('en-US') : String(val));
  });

  ctx.font = '12px system-ui, -apple-system, sans-serif';
  const maxLabelWidth = items.reduce((m, item) => Math.max(m, measureTextWidth(ctx, String(item.label ?? ''))), 0);
  const maxValWidth = valueTexts.reduce((m, text) => Math.max(m, measureTextWidth(ctx, text)), 0);
  const padRight = Math.max(64, Math.min(Math.round(width * 0.32), Math.ceil(maxValWidth) + 16));
  const minPlotW = Math.min(120, Math.max(80, Math.round(width * 0.25)));
  const maxPadLeft = Math.max(120, Math.min(Math.round(width * 0.44), width - padRight - minPlotW));
  const padLeft = Math.max(Math.min(180, maxPadLeft), Math.min(maxPadLeft, Math.ceil(maxLabelWidth) + 20));
  const plotW = Math.max(80, width - padLeft - padRight);
  const maxVal = plot.maxValue ?? Math.max(1, ...items.map(i => Number(i.value) || 0));

  ctx.fillStyle = palette.surface;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = palette.text;
  ctx.font = '600 13px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(plot.title ?? '', 14, 22);

  const labelMaxPx = Math.max(40, padLeft - 18);
  const regions = [];
  items.forEach((item, idx) => {
    const y = padTop + idx * rowH;
    const val = Number(item.value) || 0;
    const valueText = valueTexts[idx];
    const barW = Math.max(2, (val / maxVal) * plotW);

    ctx.fillStyle = palette.textMuted;
    ctx.font = '12px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(truncateToWidth(ctx, item.label, labelMaxPx), padLeft - 10, y + 16);

    ctx.fillStyle = palette.primary;
    ctx.fillRect(padLeft, y + 4, barW, rowH - 10);

    const availValPx = Math.max(40, width - (padLeft + barW + 6) - 6);
    ctx.fillStyle = palette.text;
    ctx.textAlign = 'left';
    ctx.fillText(truncateToWidth(ctx, valueText, availValPx), padLeft + barW + 6, y + 16);

    regions.push({
      kind: 'rect',
      x: padLeft,
      y: y + 4,
      w: Math.max(barW, 24),
      h: rowH - 10,
      label: `${item.label}: ${valueText}`,
    });
  });

  ctx.strokeStyle = palette.border;
  ctx.beginPath();
  ctx.moveTo(padLeft, padTop);
  ctx.lineTo(padLeft, height - padBottom);
  ctx.stroke();

  ctx.fillStyle = palette.textDim;
  ctx.font = '11px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(plot.xLabel ?? '', padLeft + plotW / 2, height - 10);

  setCanvasHitRegions(canvas, regions, { width, height });
}

function drawLovePlot(canvas, plot, palette) {
  const items = plot.items ?? [];
  const hasAfter = items.some(i => i.afterSmd !== undefined && i.afterSmd !== null);
  const rowH = 26;
  const padTop = hasAfter ? 48 : 38;
  const padBottom = 38;
  const padRight = 40;
  const { ctx, width, height } = setupCanvas(canvas, padTop + padBottom + Math.max(5, items.length) * rowH);
  ctx.font = '11px system-ui, -apple-system, sans-serif';
  const maxLabelWidth = items.reduce((m, item) => Math.max(m, measureTextWidth(ctx, String(item.label ?? ''))), 0);
  const maxPadLeft = Math.max(140, Math.min(Math.round(width * 0.44), width - padRight - 140));
  const padLeft = Math.max(Math.min(220, maxPadLeft), Math.min(maxPadLeft, Math.ceil(maxLabelWidth) + 20));
  const plotW = Math.max(120, width - padLeft - padRight);
  const allSmds = items.flatMap(i => [Number(i.smd), ...(i.afterSmd != null ? [Number(i.afterSmd)] : [])]).filter(v => Number.isFinite(v));
  const maxAbs = Math.max(0.25, ...allSmds.map(v => Math.abs(v))) * 1.15;
  const xOf = v => {
    const clamped = Number.isFinite(v) ? v : (v > 0 ? maxAbs : -maxAbs);
    return padLeft + ((clamped + maxAbs) / (2 * maxAbs)) * plotW;
  };

  ctx.fillStyle = palette.surface;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = palette.text;
  ctx.font = '600 13px system-ui, -apple-system, sans-serif';
  ctx.fillText(plot.title ?? 'Covariate balance (SMD)', 14, 22);

  if (hasAfter) {
    ctx.font = '11px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.strokeStyle = palette.textMuted;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(padLeft + 6, 36, 4.5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = palette.textMuted;
    ctx.fillText('Unadjusted', padLeft + 16, 40);

    ctx.fillStyle = palette.primary;
    ctx.beginPath();
    ctx.arc(padLeft + 96, 36, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = palette.text;
    ctx.fillText(plot.afterLabel ?? 'Adjusted', padLeft + 106, 40);
  }

  // Reference lines at 0 and ±0.1
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(xOf(0), padTop);
  ctx.lineTo(xOf(0), height - padBottom);
  ctx.stroke();

  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = palette.qualityMid;
  for (const bound of [-0.1, 0.1]) {
    if (Math.abs(bound) <= maxAbs) {
      ctx.beginPath();
      ctx.moveTo(xOf(bound), padTop);
      ctx.lineTo(xOf(bound), height - padBottom);
      ctx.stroke();
    }
  }
  ctx.restore();

  const fmtSmd = v => (Number.isFinite(v) ? v.toFixed(3) : (v > 0 ? '∞' : '-∞'));
  const regions = [];
  items.forEach((item, idx) => {
    const y = padTop + idx * rowH + rowH / 2;
    const smd = Number(item.smd) || 0;
    const x = xOf(smd);

    ctx.fillStyle = palette.textMuted;
    ctx.font = '11px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(truncateToWidth(ctx, item.label, Math.max(40, padLeft - 18)), padLeft - 10, y + 4);

    if (hasAfter && item.afterSmd != null) {
      const aSmd = Number(item.afterSmd);
      const ax = xOf(aSmd);
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(ax, y);
      ctx.stroke();

      // Unadjusted hollow circle
      ctx.fillStyle = palette.surface;
      ctx.strokeStyle = palette.textMuted;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Adjusted filled circle
      ctx.fillStyle = Math.abs(aSmd) > 0.1 ? palette.qualityLow : palette.qualityHigh;
      ctx.beginPath();
      ctx.arc(ax, y, 5, 0, Math.PI * 2);
      ctx.fill();

      regions.push({
        kind: 'point',
        x: ax,
        y,
        r: 9,
        label: `${item.label}: before ${fmtSmd(smd)} → after ${fmtSmd(aSmd)}`,
      });
    } else {
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xOf(0), y);
      ctx.lineTo(x, y);
      ctx.stroke();

      ctx.fillStyle = Math.abs(smd) > 0.1 ? palette.qualityLow : palette.qualityHigh;
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.fill();

      regions.push({
        kind: 'point',
        x,
        y,
        r: 8,
        label: `${item.label}: SMD = ${fmtSmd(smd)}${Math.abs(smd) > 0.1 ? ' (imbalanced)' : ''}`,
      });
    }
  });

  ctx.fillStyle = palette.textDim;
  ctx.font = '11px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  for (const tick of [-maxAbs, -0.1, 0, 0.1, maxAbs]) {
    ctx.fillText(tick.toFixed(2), xOf(tick), height - 18);
  }
  ctx.fillText('Standardized Mean Difference (dashed lines at ±0.1)', padLeft + plotW / 2, height - 4);

  setCanvasHitRegions(canvas, regions, { width, height });
}

function drawTimeline(canvas, plot, palette) {
  const tracks = plot.tracks ?? [];
  const points = plot.points ?? [];
  const trackH = 34;
  const padTop = 38;
  const padBottom = 38;
  const padLeft = 110;
  const padRight = 28;
  const { ctx, width, height } = setupCanvas(canvas, padTop + padBottom + Math.max(4, tracks.length) * trackH);
  const plotW = Math.max(160, width - padLeft - padRight);

  const days = points.flatMap(p => [p.day, p.endDay]);
  const minDay = Math.min(0, ...days);
  const maxDay = Math.max(1, ...days);
  const span = Math.max(1, maxDay - minDay);
  const xOf = d => padLeft + ((d - minDay) / span) * plotW;

  const trackColors = [
    palette.strandFwd,
    palette.sigUp,
    palette.primary,
    palette.qualityHigh,
    palette.strandRev,
    palette.baseC,
    palette.qualityMid,
    palette.textMuted,
  ];

  ctx.fillStyle = palette.surface;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = palette.text;
  ctx.font = '600 13px system-ui, -apple-system, sans-serif';
  ctx.fillText(plot.title ?? 'Patient timeline', 14, 22);

  // Track guides & labels
  const trackY = new Map();
  tracks.forEach((name, idx) => {
    const y = padTop + idx * trackH + trackH / 2;
    trackY.set(name, { y, color: trackColors[idx % trackColors.length] });
    ctx.strokeStyle = palette.border;
    ctx.beginPath();
    ctx.moveTo(padLeft, y);
    ctx.lineTo(width - padRight, y);
    ctx.stroke();

    ctx.fillStyle = palette.textMuted;
    ctx.font = '12px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(name, padLeft - 10, y + 4);
  });

  // Day 0 vertical index line
  const xZero = xOf(0);
  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.strokeStyle = palette.primary;
  ctx.beginPath();
  ctx.moveTo(xZero, padTop - 4);
  ctx.lineTo(xZero, height - padBottom + 4);
  ctx.stroke();
  ctx.restore();

  const regions = [];
  for (const pt of points) {
    const meta = trackY.get(pt.track);
    if (!meta) continue;
    const x1 = xOf(pt.day);
    const x2 = xOf(pt.endDay);
    ctx.fillStyle = meta.color;
    ctx.strokeStyle = meta.color;
    if (x2 - x1 >= 3) {
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(x1, meta.y);
      ctx.lineTo(x2, meta.y);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(x1, meta.y, 4, 0, Math.PI * 2);
    ctx.fill();

    regions.push({
      kind: 'point',
      x: x1,
      y: meta.y,
      r: 7,
      label: pt.label,
    });
  }

  ctx.fillStyle = palette.textDim;
  ctx.font = '11px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`Day ${minDay}`, xOf(minDay), height - 18);
  ctx.fillText('Day 0 (Index)', xZero, height - 18);
  ctx.fillText(`Day ${maxDay}`, xOf(maxDay), height - 18);
  ctx.fillText('Days relative to index date', padLeft + plotW / 2, height - 4);

  setCanvasHitRegions(canvas, regions, { width, height });
}

function drawForestPlot(canvas, plot, palette) {
  const items = (plot.items ?? []).filter(i => Number.isFinite(i.estimate) && i.estimate > 0);
  const rowH = 28;
  const padTop = 38;
  const padBottom = 38;
  const { ctx, width, height } = setupCanvas(canvas, padTop + padBottom + Math.max(4, items.length) * rowH);
  const fmtBound = v => (Number.isFinite(v) ? v.toFixed(2) : '—');
  const ciLabels = items.map(item => `${Number(item.estimate).toFixed(2)} (${fmtBound(item.lower)}–${fmtBound(item.upper)})`);
  ctx.font = '600 11px system-ui, -apple-system, sans-serif';
  const maxCiWidth = ciLabels.reduce((m, txt) => Math.max(m, measureTextWidth(ctx, txt)), 0);
  const minPlotW = width < 400 ? 84 : 120;
  const padRight = Math.min(Math.round(width * 0.42), Math.max(96, Math.ceil(maxCiWidth) + 16));
  const maxLabelWidth = items.reduce((m, item) => Math.max(m, measureTextWidth(ctx, String(item.label ?? ''))), 0);
  const maxPadLeft = Math.max(76, Math.min(Math.round(width * 0.38), width - padRight - minPlotW));
  const padLeft = Math.max(Math.min(width < 400 ? 96 : 210, maxPadLeft), Math.min(maxPadLeft, Math.ceil(maxLabelWidth) + 20));
  const plotW = Math.max(minPlotW, width - padLeft - padRight);

  const logs = [];
  for (const it of items) {
    logs.push(Math.log(it.estimate));
    if (Number.isFinite(it.lower) && it.lower > 0) logs.push(Math.log(it.lower));
    if (Number.isFinite(it.upper) && it.upper > 0) logs.push(Math.log(it.upper));
  }
  const maxAbsLog = Math.min(Math.log(1000), Math.max(Math.log(2), ...logs.map(v => Math.abs(v))) * 1.15);
  const xOfLog = lv => {
    const clamped = Math.max(-maxAbsLog, Math.min(maxAbsLog, lv));
    return padLeft + ((clamped + maxAbsLog) / (2 * maxAbsLog)) * plotW;
  };
  const xOf = val => xOfLog(Math.log(Math.max(1e-6, val)));

  ctx.fillStyle = palette.surface;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = palette.text;
  ctx.font = '600 13px system-ui, -apple-system, sans-serif';
  ctx.fillText(plot.title ?? 'Effect estimates (95% CI)', 14, 22);

  // Null effect vertical reference line at RR/IRR = 1.0
  const xNull = xOf(1);
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = palette.textMuted;
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.moveTo(xNull, padTop - 4);
  ctx.lineTo(xNull, height - padBottom + 4);
  ctx.stroke();
  ctx.restore();

  const regions = [];
  items.forEach((item, idx) => {
    const y = padTop + idx * rowH + rowH / 2;
    const isSummary = Boolean(item.summary);
    const est = Number(item.estimate);
    const hasLo = Number.isFinite(item.lower);
    const hasHi = Number.isFinite(item.upper);
    const minVisible = Math.exp(-maxAbsLog);
    const maxVisible = Math.exp(maxAbsLog);
    const lo = hasLo ? Math.max(minVisible, Number(item.lower)) : est;
    const hi = hasHi ? Math.min(maxVisible, Number(item.upper)) : est;
    const loClipped = hasLo && Number(item.lower) < minVisible;
    const hiClipped = hasHi && Number(item.upper) > maxVisible;
    const xEst = xOf(est);
    const xLo = xOf(lo);
    const xHi = xOf(hi);

    ctx.fillStyle = isSummary ? palette.text : palette.textMuted;
    ctx.font = isSummary ? '600 11px system-ui, -apple-system, sans-serif' : '11px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(truncateToWidth(ctx, item.label, Math.max(40, padLeft - 18)), padLeft - 10, y + 4);

    if (isSummary) {
      // Pooled / calibrated summary diamond
      ctx.fillStyle = palette.primary;
      ctx.beginPath();
      ctx.moveTo(xLo, y);
      ctx.lineTo(xEst, y - 6);
      ctx.lineTo(xHi, y);
      ctx.lineTo(xEst, y + 6);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.strokeStyle = palette.textMuted;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(xLo, y);
      ctx.lineTo(xHi, y);
      ctx.stroke();

      if (loClipped) {
        ctx.beginPath();
        ctx.moveTo(xLo + 5, y - 4);
        ctx.lineTo(xLo, y);
        ctx.lineTo(xLo + 5, y + 4);
        ctx.stroke();
      }
      if (hiClipped) {
        ctx.beginPath();
        ctx.moveTo(xHi - 5, y - 4);
        ctx.lineTo(xHi, y);
        ctx.lineTo(xHi - 5, y + 4);
        ctx.stroke();
      }

      ctx.fillStyle = (Number(item.lower) > 1 || Number(item.upper) < 1) ? palette.primary : palette.text;
      ctx.fillRect(xEst - 4, y - 4, 8, 8);
    }

    const ciText = ciLabels[idx];
    ctx.fillStyle = isSummary ? palette.text : palette.textMuted;
    ctx.textAlign = 'left';
    ctx.fillText(truncateToWidth(ctx, ciText, Math.max(40, padRight - 12)), padLeft + plotW + 8, y + 4);

    regions.push({
      kind: 'point',
      x: xEst,
      y,
      r: 10,
      label: `${item.label}: ${ciText}`,
    });
  });

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padLeft, height - padBottom);
  ctx.lineTo(padLeft + plotW, height - padBottom);
  ctx.stroke();

  ctx.fillStyle = palette.textDim;
  ctx.font = '11px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  const candidateTicks = maxAbsLog > Math.log(25)
    ? [0.01, 0.1, 1, 10, 100, 500]
    : [0.25, 0.5, 1, 2, 4, 8, 16];
  const tickVals = candidateTicks.filter(v => Math.abs(Math.log(v)) <= maxAbsLog + 0.01);
  for (const tv of tickVals) {
    ctx.fillText(String(tv), xOf(tv), height - 18);
  }
  ctx.fillText(plot.xLabel ?? 'Rate / Risk Ratio (log scale, dashed line = 1.0)', padLeft + plotW / 2, height - 4);

  setCanvasHitRegions(canvas, regions, { width, height });
}

function drawStepCurves(canvas, plot, palette) {
  const series = plot.series ?? [];
  const padBottom = 40;
  const padLeft = 58;
  const padRight = 24;
  // Measure tentative legend layout to wrap across rows cleanly on narrow canvases
  const probeWidth = Math.max(320, Math.round(canvas.getBoundingClientRect().width) || 640);
  const maxLegendWidth = Math.max(160, probeWidth - padLeft - padRight);
  const legendEntries = series.map((s, sIdx) => {
    const lbl = truncate(s.label ?? `Arm ${sIdx + 1}`, 26);
    const w = Math.max(88, Math.ceil(lbl.length * 6.5) + 28);
    return { lbl, w };
  });
  let legendRow = 0;
  let curX = 0;
  const legendPos = legendEntries.map(entry => {
    if (curX > 0 && curX + entry.w > maxLegendWidth) {
      legendRow += 1;
      curX = 0;
    }
    const pos = { x: padLeft + curX, row: legendRow, lbl: entry.lbl };
    curX += entry.w;
    return pos;
  });
  const legendRows = legendRow + 1;
  const padTop = 30 + legendRows * 16;
  const { ctx, width, height } = setupCanvas(canvas, 290 + legendRows * 16);
  const plotW = Math.max(160, width - padLeft - padRight);
  const plotH = Math.max(120, height - padTop - padBottom);

  const allPts = series.flatMap(s => s.points ?? []);
  const maxX = Math.max(1, plot.maxX ?? Math.max(...allPts.map(p => p.t), 1));
  const rawMaxY = Math.max(0.05, ...allPts.map(p => p.y));
  const maxY = plot.maxY ?? Math.min(1, Math.ceil(rawMaxY * 10) / 10);
  const xOf = t => padLeft + (Math.max(0, Math.min(maxX, t)) / maxX) * plotW;
  const yOf = y => padTop + (1 - Math.max(0, Math.min(maxY, y)) / maxY) * plotH;

  ctx.fillStyle = palette.surface;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = palette.text;
  ctx.font = '600 13px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(plot.title ?? 'Cumulative Incidence', 14, 22);

  // Horizontal grid + Y ticks
  ctx.font = '11px system-ui, -apple-system, sans-serif';
  for (let i = 0; i <= 4; i += 1) {
    const val = (maxY * i) / 4;
    const y = yOf(val);
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, y);
    ctx.lineTo(padLeft + plotW, y);
    ctx.stroke();

    ctx.fillStyle = palette.textMuted;
    ctx.textAlign = 'right';
    ctx.fillText(`${(val * 100).toFixed(val < 0.1 && val > 0 ? 1 : 0)}%`, padLeft - 8, y + 4);
  }

  // X ticks
  ctx.textAlign = 'center';
  for (let i = 0; i <= 4; i += 1) {
    const day = Math.round((maxX * i) / 4);
    ctx.fillStyle = palette.textMuted;
    ctx.fillText(`${day}d`, xOf(day), height - 18);
  }
  ctx.fillText(plot.xLabel ?? 'Follow-up (days)', padLeft + plotW / 2, height - 4);

  const colors = [palette.primary, palette.sigUp, palette.strandFwd, palette.qualityHigh];
  const regions = [];

  series.forEach((s, sIdx) => {
    const color = colors[sIdx % colors.length];
    const pts = (s.points ?? []).slice().sort((a, b) => a.t - b.t);
    const lPos = legendPos[sIdx];
    const ly = 30 + lPos.row * 16;
    // Legend swatch
    ctx.fillStyle = color;
    ctx.fillRect(lPos.x, ly, 12, 3);
    ctx.fillStyle = palette.textMuted;
    ctx.textAlign = 'left';
    ctx.font = '11px system-ui, -apple-system, sans-serif';
    ctx.fillText(lPos.lbl, lPos.x + 16, ly + 5);

    if (!pts.length) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    if (s.dashed) ctx.setLineDash([5, 3]);
    ctx.beginPath();
    let prevX = xOf(pts[0].t);
    let prevY = yOf(pts[0].y);
    ctx.moveTo(prevX, prevY);
    for (let i = 1; i < pts.length; i += 1) {
      const nx = xOf(pts[i].t);
      const ny = yOf(pts[i].y);
      ctx.lineTo(nx, prevY);
      ctx.lineTo(nx, ny);
      prevX = nx;
      prevY = ny;
    }
    ctx.stroke();
    ctx.restore();

    const step = Math.max(1, Math.floor(pts.length / 25));
    const sampleIdx = new Set();
    for (let i = 0; i < pts.length; i += step) sampleIdx.add(i);
    sampleIdx.add(pts.length - 1);
    for (const i of sampleIdx) {
      const p = pts[i];
      regions.push({
        kind: 'point',
        x: xOf(p.t),
        y: yOf(p.y),
        r: 7,
        label: `${s.label} · Day ${p.t}: ${(p.y * 100).toFixed(2)}%${p.atRisk !== undefined ? ` (at risk: ${p.atRisk})` : ''}`,
      });
    }
  });

  setCanvasHitRegions(canvas, regions, { width, height });
}

function drawRocCalibration(canvas, plot, palette) {
  const { ctx, width, height } = setupCanvas(canvas, 320);
  const rocPts = plot.rocPoints ?? [];
  const calPts = plot.calibrationPoints ?? [];
  const padTop = 44;
  const padBottom = 40;
  const padLeft = 50;
  const padRight = 20;
  const gap = Math.max(58, Math.round(width * 0.08));
  const panelW = Math.max(96, Math.floor((width - padLeft - padRight - gap) / 2));
  const panelH = Math.max(120, height - padTop - padBottom);
  const leftX0 = padLeft;
  const rightX0 = padLeft + panelW + gap;

  ctx.fillStyle = palette.surface;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = palette.text;
  ctx.font = '600 13px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(plot.title ?? 'Discrimination (ROC) & Calibration', 14, 20);

  const regions = [];
  const drawAxes = (x0, subtitle, xLbl, yLbl, maxAxis = 1) => {
    ctx.fillStyle = palette.textMuted;
    ctx.font = '600 11px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(subtitle, x0, 36);

    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(x0, padTop, panelW, panelH);

    // 45-degree reference diagonal
    ctx.save();
    ctx.strokeStyle = palette.textDim;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x0, padTop + panelH);
    ctx.lineTo(x0 + panelW, padTop);
    ctx.stroke();
    ctx.restore();

    ctx.font = '10px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = palette.textDim;
    for (let i = 0; i <= 4; i += 1) {
      const frac = i / 4;
      const v = maxAxis * frac;
      const lbl = maxAxis === 1 ? v.toFixed(2).replace(/\.00$/, '') : `${Math.round(v)}%`;
      const x = x0 + frac * panelW;
      const y = padTop + (1 - frac) * panelH;
      ctx.textAlign = 'center';
      ctx.fillText(lbl, x, padTop + panelH + 14);
      ctx.textAlign = 'right';
      ctx.fillText(lbl, x0 - 6, y + 3);
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = palette.textMuted;
    ctx.fillText(xLbl, x0 + panelW / 2, height - 6);
    ctx.save();
    ctx.translate(x0 - 36, padTop + panelH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(yLbl, 0, 0);
    ctx.restore();
  };

  // Left panel: ROC curve
  drawAxes(leftX0, plot.rocSubtitle ?? 'Held-out ROC Curve', '1 − Specificity (FPR)', 'Sensitivity (TPR)', 1);
  if (rocPts.length) {
    ctx.save();
    ctx.strokeStyle = palette.primary;
    ctx.lineWidth = 2;
    ctx.beginPath();
    rocPts.forEach((p, idx) => {
      const x = leftX0 + Math.max(0, Math.min(1, p.fpr)) * panelW;
      const y = padTop + (1 - Math.max(0, Math.min(1, p.tpr))) * panelH;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();

    const step = Math.max(1, Math.floor(rocPts.length / 20));
    for (let i = 0; i < rocPts.length; i += step) {
      const p = rocPts[i];
      regions.push({
        kind: 'point',
        x: leftX0 + p.fpr * panelW,
        y: padTop + (1 - p.tpr) * panelH,
        r: 7,
        label: `ROC · FPR ${(p.fpr * 100).toFixed(1)}%, TPR ${(p.tpr * 100).toFixed(1)}%`,
      });
    }
  }

  // Right panel: Calibration plot
  const rawMaxPct = Math.max(10, ...calPts.flatMap(p => [p.predPct, p.obsPct]));
  const maxCalPct = Math.min(100, Math.ceil(rawMaxPct / 10) * 10);
  drawAxes(rightX0, plot.calSubtitle ?? 'Calibration (Deciles)', 'Mean Predicted Risk (%)', 'Observed Risk (%)', maxCalPct);
  if (calPts.length) {
    ctx.save();
    ctx.strokeStyle = palette.sigUp;
    ctx.lineWidth = 2;
    ctx.beginPath();
    calPts.forEach((p, idx) => {
      const x = rightX0 + Math.max(0, Math.min(1, p.predPct / maxCalPct)) * panelW;
      const y = padTop + (1 - Math.max(0, Math.min(1, p.obsPct / maxCalPct))) * panelH;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();

    for (const p of calPts) {
      const x = rightX0 + Math.max(0, Math.min(1, p.predPct / maxCalPct)) * panelW;
      const y = padTop + (1 - Math.max(0, Math.min(1, p.obsPct / maxCalPct))) * panelH;
      ctx.fillStyle = palette.sigUp;
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fill();
      regions.push({
        kind: 'point',
        x,
        y,
        r: 8,
        label: `${p.label}: predicted ${p.predPct}%, observed ${p.obsPct}%`,
      });
    }
  }

  setCanvasHitRegions(canvas, regions, { width, height });
}

export function drawOmopChart(canvas, plot) {
  if (!canvas || !plot) return;
  const palette = readGenomicsPalette(canvas.ownerDocument);
  if (plot.kind === 'love') drawLovePlot(canvas, plot, palette);
  else if (plot.kind === 'timeline') drawTimeline(canvas, plot, palette);
  else if (plot.kind === 'forest') drawForestPlot(canvas, plot, palette);
  else if (plot.kind === 'step') drawStepCurves(canvas, plot, palette);
  else if (plot.kind === 'roc_cal') drawRocCalibration(canvas, plot, palette);
  else drawHbar(canvas, plot, palette);
}

export async function exportChartPng(canvas, appName) {
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Could not export plot PNG.'))), 'image/png');
  });
  return new File([blob], `${appName}_plot.png`, { type: 'image/png' });
}
