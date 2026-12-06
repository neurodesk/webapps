// Pure SVG chart builders in the shared imaging-workspace vocabulary (.nd-chart* in
// imaging-workspace.css): zero colour literals, zero inline styles, light/dark via tokens.
// Pure string output so every chart can be unit-tested under Node.

function escapeXml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmt(value) {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 100) return value.toFixed(0);
  if (abs >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

function extentOf(arrays) {
  let min = Infinity;
  let max = -Infinity;
  for (const arr of arrays) {
    if (!arr) continue;
    for (let i = 0; i < arr.length; i += 1) {
      const v = arr[i];
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [-1, 1];
  if (min === max) return [min - 1, max + 1];
  const pad = (max - min) * 0.08;
  return [min - pad, max + pad];
}

/**
 * Observed vs. predicted (or target vs. peak-seed) time-series SVG.
 */
export function timecourseSvg({ times, observed, predicted, predictedLabel = "Predicted", xLabel = "Time (s)", ariaLabel = "Observed and predicted time series" }) {
  const width = 340;
  const height = 200;
  const margin = { left: 42, right: 12, top: 12, bottom: 30 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const n = observed?.length ?? 0;
  if (n < 2) {
    return `<svg class="nd-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(ariaLabel)}"><text x="${width / 2}" y="${height / 2}" text-anchor="middle">No time series available</text></svg>`;
  }
  const tMin = times ? times[0] : 0;
  const tMax = times ? times[n - 1] : n - 1;
  const tSpan = tMax - tMin || 1;
  const [yMin, yMax] = extentOf([observed, predicted]);
  const ySpan = yMax - yMin || 1;

  const px = (i) => margin.left + (((times ? times[i] : i) - tMin) / tSpan) * plotW;
  const py = (v) => margin.top + (1 - (v - yMin) / ySpan) * plotH;

  const polyline = (arr) => {
    const segs = [];
    let drawing = false;
    for (let i = 0; i < Math.min(n, arr.length); i += 1) {
      if (!Number.isFinite(arr[i])) {
        drawing = false;
        continue;
      }
      segs.push(`${drawing ? "L" : "M"}${px(i).toFixed(1)},${py(arr[i]).toFixed(1)}`);
      drawing = true;
    }
    return segs.join("");
  };

  const parts = [];
  for (let tick = 0; tick <= 4; tick += 1) {
    const val = yMin + (ySpan * tick) / 4;
    const y = py(val).toFixed(1);
    parts.push(`<line class="nd-chart-gridline" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(`<text x="${margin.left - 5}" y="${(Number(y) + 3).toFixed(1)}" text-anchor="end">${fmt(val)}</text>`);
  }
  for (let tick = 0; tick <= 4; tick += 1) {
    const tVal = tMin + (tSpan * tick) / 4;
    const x = (margin.left + (plotW * tick) / 4).toFixed(1);
    parts.push(`<text x="${x}" y="${height - margin.bottom + 13}" text-anchor="middle">${fmt(tVal)}</text>`);
  }
  parts.push(`<text x="${(margin.left + plotW / 2).toFixed(1)}" y="${height - 4}" text-anchor="middle">${escapeXml(xLabel)}</text>`);
  parts.push(`<line class="nd-chart-axis" x1="${margin.left}" x2="${width - margin.right}" y1="${height - margin.bottom}" y2="${height - margin.bottom}"/>`);
  parts.push(`<line class="nd-chart-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);

  // Observed trace (distinct dashed/muted line) and predicted/seed trace (solid primary green).
  parts.push(`<path class="nd-chart-range" fill="none" stroke-width="1.3" d="${polyline(observed)}"/>`);
  if (predicted?.length) {
    parts.push(`<path class="nd-chart-median" d="${polyline(predicted)}"/>`);
  }
  return `<svg class="nd-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(ariaLabel)}: Observed${predicted?.length ? ` vs ${escapeXml(predictedLabel)}` : ""}">${parts.join("")}</svg>`;
}

/**
 * 2D spatial pRF heatmap over [-extent, +extent] degrees with crosshair axes and peak marker.
 */
export function profileHeatmapSvg({ grid, side, height: rows = side, extent = 10, peak = null, ariaLabel = "2D pRF spatial profile" }) {
  const width = 220;
  const height = 220;
  const margin = { left: 32, right: 12, top: 12, bottom: 28 };
  const size = Math.min(width - margin.left - margin.right, height - margin.top - margin.bottom);
  const x0 = margin.left;
  const y0 = margin.top;
  const cellW = size / side;
  const cellH = size / rows;

  let maxAbs = 0;
  for (let i = 0; i < grid.length; i += 1) {
    if (Number.isFinite(grid[i])) maxAbs = Math.max(maxAbs, Math.abs(grid[i]));
  }
  maxAbs ||= 1;

  const parts = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < side; c += 1) {
      const value = grid[r * side + c];
      if (!Number.isFinite(value) || value === 0) continue;
      const norm = Math.min(1, Math.abs(value) / maxAbs);
      if (norm < 0.03) continue;
      if (value > 0) {
        parts.push(`<rect class="nd-chart-band-inner" x="${(x0 + c * cellW).toFixed(1)}" y="${(y0 + r * cellH).toFixed(1)}" width="${(cellW + 0.4).toFixed(1)}" height="${(cellH + 0.4).toFixed(1)}" opacity="${norm.toFixed(2)}"/>`);
      } else {
        parts.push(`<rect class="nd-chart-note" x="${(x0 + c * cellW).toFixed(1)}" y="${(y0 + r * cellH).toFixed(1)}" width="${(cellW + 0.4).toFixed(1)}" height="${(cellH + 0.4).toFixed(1)}" opacity="${(norm * 0.45).toFixed(2)}"/>`);
      }
    }
  }
  const midX = (x0 + size / 2).toFixed(1);
  const midY = (y0 + size / 2).toFixed(1);
  parts.push(`<rect class="nd-chart-axis" fill="none" x="${x0}" y="${y0}" width="${size}" height="${size}"/>`);
  parts.push(`<line class="nd-chart-gridline" x1="${x0}" x2="${x0 + size}" y1="${midY}" y2="${midY}"/>`);
  parts.push(`<line class="nd-chart-gridline" x1="${midX}" x2="${midX}" y1="${y0}" y2="${y0 + size}"/>`);
  parts.push(`<text x="${x0}" y="${y0 + size + 12}" text-anchor="start">-${fmt(extent)}°</text>`);
  parts.push(`<text x="${midX}" y="${y0 + size + 12}" text-anchor="middle">0°</text>`);
  parts.push(`<text x="${x0 + size}" y="${y0 + size + 12}" text-anchor="end">+${fmt(extent)}°</text>`);
  parts.push(`<text x="${x0 - 4}" y="${y0 + 7}" text-anchor="end">+${fmt(extent)}°</text>`);
  parts.push(`<text x="${x0 - 4}" y="${y0 + size}" text-anchor="end">-${fmt(extent)}°</text>`);

  if (peak && Number.isFinite(peak.x) && Number.isFinite(peak.y)) {
    const cx = x0 + ((peak.x + extent) / (2 * extent)) * size;
    const cy = y0 + ((extent - peak.y) / (2 * extent)) * size;
    if (cx >= x0 && cx <= x0 + size && cy >= y0 && cy <= y0 + size) {
      parts.push(`<circle class="nd-chart-marker" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.5"/>`);
    }
  }
  return `<svg class="nd-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(ariaLabel)}">${parts.join("")}</svg>`;
}

/**
 * Connective-field correlation profile over seed vertices plotted in template visual space.
 */
export function cfProfileSvg({ points, peakIndex = -1, extent = 10, ariaLabel = "Connective field seed profile" }) {
  const width = 220;
  const height = 220;
  const margin = { left: 32, right: 12, top: 12, bottom: 28 };
  const size = Math.min(width - margin.left - margin.right, height - margin.top - margin.bottom);
  const x0 = margin.left;
  const y0 = margin.top;
  const px = (x) => x0 + ((x + extent) / (2 * extent)) * size;
  const py = (y) => y0 + ((extent - y) / (2 * extent)) * size;
  const midX = (x0 + size / 2).toFixed(1);
  const midY = (y0 + size / 2).toFixed(1);

  const parts = [
    `<rect class="nd-chart-axis" fill="none" x="${x0}" y="${y0}" width="${size}" height="${size}"/>`,
    `<line class="nd-chart-gridline" x1="${x0}" x2="${x0 + size}" y1="${midY}" y2="${midY}"/>`,
    `<line class="nd-chart-gridline" x1="${midX}" x2="${midX}" y1="${y0}" y2="${y0 + size}"/>`,
    `<text x="${x0}" y="${y0 + size + 12}" text-anchor="start">-${fmt(extent)}°</text>`,
    `<text x="${midX}" y="${y0 + size + 12}" text-anchor="middle">0°</text>`,
    `<text x="${x0 + size}" y="${y0 + size + 12}" text-anchor="end">+${fmt(extent)}°</text>`,
  ];
  let maxR = 0;
  for (const pt of points) if (pt.r > maxR) maxR = pt.r;
  maxR ||= 1;
  const step = Math.max(1, Math.floor(points.length / 1500));
  for (let i = 0; i < points.length; i += step) {
    const pt = points[i];
    if (pt.r <= 0) {
      parts.push(`<circle class="nd-chart-note" cx="${px(pt.x).toFixed(1)}" cy="${py(pt.y).toFixed(1)}" r="1.4" opacity="0.22"/>`);
      continue;
    }
    const opacity = (0.15 + 0.85 * Math.min(1, pt.r / maxR)).toFixed(2);
    parts.push(`<circle class="nd-chart-band-inner" cx="${px(pt.x).toFixed(1)}" cy="${py(pt.y).toFixed(1)}" r="2.2" opacity="${opacity}"/>`);
  }
  if (peakIndex >= 0 && points[peakIndex]) {
    const pk = points[peakIndex];
    parts.push(`<circle class="nd-chart-marker" cx="${px(pk.x).toFixed(1)}" cy="${py(pk.y).toFixed(1)}" r="4"/>`);
  }
  return `<svg class="nd-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(ariaLabel)}">${parts.join("")}</svg>`;
}

/**
 * Cross-vertex or cross-result scatter SVG with optional identity line and selected-vertex highlight.
 */
export function scatterSvg({
  points,
  xLabel,
  yLabel,
  identity = false,
  symmetric = false,
  selectedVertex = null,
  ariaLabel = "Comparison scatter plot",
}) {
  const width = 320;
  const height = 220;
  const margin = { left: 42, right: 12, top: 12, bottom: 30 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  if (!points?.length) {
    return `<svg class="nd-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(ariaLabel)}"><text x="${width / 2}" y="${height / 2}" text-anchor="middle">No vertices above R² threshold</text></svg>`;
  }

  let [xMin, xMax] = extentOf([points.map((p) => p.x)]);
  let [yMin, yMax] = extentOf([points.map((p) => p.y)]);
  if (identity) {
    const lo = Math.min(xMin, yMin);
    const hi = Math.max(xMax, yMax);
    xMin = yMin = lo;
    xMax = yMax = hi;
  } else if (symmetric) {
    const m = Math.max(Math.abs(xMin), Math.abs(xMax), Math.abs(yMin), Math.abs(yMax)) || 1;
    xMin = yMin = -m;
    xMax = yMax = m;
  }
  const xSpan = xMax - xMin || 1;
  const ySpan = yMax - yMin || 1;
  const px = (x) => margin.left + ((x - xMin) / xSpan) * plotW;
  const py = (y) => margin.top + (1 - (y - yMin) / ySpan) * plotH;

  const parts = [];
  for (let tick = 0; tick <= 4; tick += 1) {
    const yVal = yMin + (ySpan * tick) / 4;
    const y = py(yVal).toFixed(1);
    parts.push(`<line class="nd-chart-gridline" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(`<text x="${margin.left - 5}" y="${(Number(y) + 3).toFixed(1)}" text-anchor="end">${fmt(yVal)}</text>`);
    const xVal = xMin + (xSpan * tick) / 4;
    const x = px(xVal).toFixed(1);
    parts.push(`<text x="${x}" y="${height - margin.bottom + 12}" text-anchor="middle">${fmt(xVal)}</text>`);
  }
  parts.push(`<text x="${(margin.left + plotW / 2).toFixed(1)}" y="${height - 4}" text-anchor="middle">${escapeXml(xLabel)}</text>`);
  parts.push(`<text x="${margin.left + 4}" y="${margin.top + 8}" text-anchor="start">${escapeXml(yLabel)}</text>`);
  parts.push(`<line class="nd-chart-axis" x1="${margin.left}" x2="${width - margin.right}" y1="${height - margin.bottom}" y2="${height - margin.bottom}"/>`);
  parts.push(`<line class="nd-chart-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);

  if (symmetric) {
    parts.push(`<line class="nd-chart-gridline" x1="${margin.left}" x2="${width - margin.right}" y1="${py(0).toFixed(1)}" y2="${py(0).toFixed(1)}"/>`);
    parts.push(`<line class="nd-chart-gridline" x1="${px(0).toFixed(1)}" x2="${px(0).toFixed(1)}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);
  }
  if (identity) {
    parts.push(`<line class="nd-chart-level" x1="${px(xMin).toFixed(1)}" y1="${py(xMin).toFixed(1)}" x2="${px(xMax).toFixed(1)}" y2="${py(xMax).toFixed(1)}"/>`);
  }

  let selected = null;
  for (const pt of points) {
    if (pt.vertex === selectedVertex) {
      selected = pt;
      continue;
    }
    parts.push(`<circle class="nd-chart-band-inner" cx="${px(pt.x).toFixed(1)}" cy="${py(pt.y).toFixed(1)}" r="2" opacity="0.9"/>`);
  }
  if (selected) {
    parts.push(`<circle class="nd-chart-marker" cx="${px(selected.x).toFixed(1)}" cy="${py(selected.y).toFixed(1)}" r="4.5"/>`);
  }
  return `<svg class="nd-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(ariaLabel)}">${parts.join("")}</svg>`;
}
