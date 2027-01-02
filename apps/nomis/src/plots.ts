import type { AsymmetryRow, MeasureZScore } from "./types.ts";

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Z-score distribution histogram overlaid with the standard normal N(0, 1) reference density
 * and +/- outlier threshold markers. Wrapped in a horizontally scrollable container so text
 * remains readable on narrow phones.
 */
export function renderDistributionPlot(
  measures: MeasureZScore[],
  outlierThreshold: number,
): string {
  const width = 620;
  const height = 225;
  const padL = 36;
  const padR = 20;
  const padT = 18;
  const padB = 40;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const zMin = -4.5;
  const zMax = 4.5;
  const bins = 36;
  const step = (zMax - zMin) / bins;
  const counts = new Array<number>(bins).fill(0);

  for (const m of measures) {
    const idx = clamp(Math.floor((m.zScore - zMin) / step), 0, bins - 1);
    counts[idx] += 1;
  }

  const n = Math.max(1, measures.length);
  const densities = counts.map((c) => c / (n * step));
  const normalPeak = 1 / Math.sqrt(2 * Math.PI);
  const maxDensity = Math.max(normalPeak * 1.15, ...densities) * 1.12;

  const xOf = (z: number) => padL + ((z - zMin) / (zMax - zMin)) * plotW;
  const yOf = (d: number) => padT + plotH - (d / maxDensity) * plotH;

  const bars: string[] = [];
  for (let i = 0; i < bins; i++) {
    const center = zMin + (i + 0.5) * step;
    const x = xOf(zMin + i * step) + 1;
    const w = Math.max(1, plotW / bins - 2);
    const y = yOf(densities[i]);
    const h = Math.max(0, padT + plotH - y);
    const cls = Math.abs(center) >= outlierThreshold ? "nomis-bar-outlier" : "nomis-bar";
    bars.push(
      `<rect class="${cls}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="1"><title>Z ${center.toFixed(2)}: ${counts[i]} measures</title></rect>`,
    );
  }

  const curvePts: string[] = [];
  for (let s = 0; s <= 90; s++) {
    const z = zMin + ((zMax - zMin) * s) / 90;
    const pdf = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
    curvePts.push(`${xOf(z).toFixed(1)},${yOf(pdf).toFixed(1)}`);
  }

  const ticks = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
  const tickMarkup = ticks
    .map((t) => {
      const x = xOf(t).toFixed(1);
      return `<line class="nomis-axis-tick" x1="${x}" y1="${padT + plotH}" x2="${x}" y2="${padT + plotH + 4}" /><text class="nomis-axis-text" x="${x}" y="${padT + plotH + 18}" text-anchor="middle">${t}</text>`;
    })
    .join("");

  const xNeg = xOf(-outlierThreshold).toFixed(1);
  const xPos = xOf(outlierThreshold).toFixed(1);
  const xZero = xOf(0).toFixed(1);

  return `<div class="nd-table-scroll" tabindex="0" role="region" aria-label="Z-score distribution plot"><svg class="nomis-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Distribution of normative Z-scores compared against the standard normal curve">
    <line class="nomis-grid-line" x1="${xZero}" y1="${padT}" x2="${xZero}" y2="${padT + plotH}" />
    <line class="nomis-threshold-line" x1="${xNeg}" y1="${padT}" x2="${xNeg}" y2="${padT + plotH}" />
    <line class="nomis-threshold-line" x1="${xPos}" y1="${padT}" x2="${xPos}" y2="${padT + plotH}" />
    ${bars.join("")}
    <polyline class="nomis-ref-curve" fill="none" points="${curvePts.join(" ")}" />
    <line class="nomis-axis-line" x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" />
    ${tickMarkup}
    <text class="nomis-axis-text" x="${(padL + plotW / 2).toFixed(1)}" y="${height - 5}" text-anchor="middle">Normative Z-score (dashed: ±${outlierThreshold.toFixed(2)}, curve: N(0, 1))</text>
  </svg></div>`;
}

/**
 * Horizontal diverging lollipop chart of the top regional deviations ranked by |Z|.
 * Reserves symmetric left/right value gutters so numeric labels never collide with region names.
 */
export function renderTopDeviationsPlot(
  measures: MeasureZScore[],
  outlierThreshold: number,
  maxItems = 20,
): string {
  const top = [...measures]
    .sort((a, b) => Math.abs(b.zScore) - Math.abs(a.zScore))
    .slice(0, maxItems);
  if (top.length === 0) {
    return `<p class="nd-report-notes">No measures match the current filter.</p>`;
  }

  const rowH = 24;
  const labelRight = 216;
  const valueGutter = 52;
  const plotLeft = labelRight + valueGutter;
  const padR = valueGutter + 6;
  const padT = 18;
  const padB = 30;
  const width = 620;
  const height = padT + padB + top.length * rowH;
  const plotW = width - plotLeft - padR;

  const maxAbs = Math.max(outlierThreshold + 0.5, 3.0, ...top.map((m) => Math.abs(m.zScore))) * 1.05;
  const xOf = (z: number) => plotLeft + ((z + maxAbs) / (2 * maxAbs)) * plotW;
  const xZero = xOf(0);
  const xNeg = xOf(-outlierThreshold);
  const xPos = xOf(outlierThreshold);

  const rows = top
    .map((m, idx) => {
      const y = padT + idx * rowH + rowH / 2;
      const x = xOf(m.zScore);
      const cls = m.isOutlier
        ? m.zScore < 0
          ? "nomis-lollipop-neg"
          : "nomis-lollipop-pos"
        : "nomis-lollipop-normal";
      const label = m.displayName.length > 27 ? `${m.displayName.slice(0, 26)}…` : m.displayName;
      const valText = m.zScore >= 0 ? `+${m.zScore.toFixed(2)}` : m.zScore.toFixed(2);
      const valX = m.zScore >= 0 ? x + 8 : x - 8;
      const anchor = m.zScore >= 0 ? "start" : "end";
      return `<g>
        <text class="nomis-label-text" x="${labelRight - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end">${esc(label)}</text>
        <line class="nomis-stem ${cls}" x1="${xZero.toFixed(1)}" y1="${y.toFixed(1)}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" />
        <circle class="${cls}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4"><title>${esc(m.displayName)} (${esc(m.atlasGroup)}): Z=${m.zScore.toFixed(3)}, ${m.centile.toFixed(1)}th centile</title></circle>
        <text class="nomis-val-text" x="${valX.toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="${anchor}">${valText}</text>
      </g>`;
    })
    .join("");

  const axisY = padT + top.length * rowH + 4;
  return `<div class="nd-table-scroll" tabindex="0" role="region" aria-label="Top regional Z-score deviations plot"><svg class="nomis-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Top regional normative Z-score deviations">
    <line class="nomis-grid-line" x1="${xZero.toFixed(1)}" y1="${padT - 4}" x2="${xZero.toFixed(1)}" y2="${axisY}" />
    <line class="nomis-threshold-line" x1="${xNeg.toFixed(1)}" y1="${padT - 4}" x2="${xNeg.toFixed(1)}" y2="${axisY}" />
    <line class="nomis-threshold-line" x1="${xPos.toFixed(1)}" y1="${padT - 4}" x2="${xPos.toFixed(1)}" y2="${axisY}" />
    ${rows}
    <text class="nomis-axis-text" x="${xNeg.toFixed(1)}" y="${height - 6}" text-anchor="middle">−${outlierThreshold.toFixed(2)}</text>
    <text class="nomis-axis-text" x="${xZero.toFixed(1)}" y="${height - 6}" text-anchor="middle">0</text>
    <text class="nomis-axis-text" x="${xPos.toFixed(1)}" y="${height - 6}" text-anchor="middle">+${outlierThreshold.toFixed(2)}</text>
  </svg></div>`;
}

/**
 * Left vs Right hemisphere normative Z-score scatter plot with identity diagonal.
 */
export function renderAsymmetryScatter(rows: AsymmetryRow[], outlierThreshold: number): string {
  if (rows.length === 0) {
    return `<p class="nd-report-notes">No paired left/right hemisphere measures available.</p>`;
  }
  const size = 340;
  const padL = 48;
  const padR = 18;
  const padT = 16;
  const padB = 38;
  const plotW = size - padL - padR;
  const plotH = size - padT - padB;
  const lim = Math.max(3.5, ...rows.map((r) => Math.max(Math.abs(r.lhZ), Math.abs(r.rhZ)))) * 1.08;

  const xOf = (z: number) => padL + ((z + lim) / (2 * lim)) * plotW;
  const yOf = (z: number) => padT + plotH - ((z + lim) / (2 * lim)) * plotH;

  const dots = rows
    .map((r) => {
      const cls = Math.abs(r.zDiff) >= outlierThreshold ? "nomis-lollipop-neg" : "nomis-lollipop-normal";
      return `<circle class="${cls}" cx="${xOf(r.lhZ).toFixed(1)}" cy="${yOf(r.rhZ).toFixed(1)}" r="3.4"><title>${esc(r.structure)} (${esc(r.atlasGroup)}): LH Z=${r.lhZ.toFixed(2)}, RH Z=${r.rhZ.toFixed(2)}, ΔZ=${r.zDiff.toFixed(2)}</title></circle>`;
    })
    .join("");

  return `<svg class="nomis-chart nomis-chart-square" viewBox="0 0 ${size} ${size}" role="img" aria-label="Left versus right hemisphere normative Z-scores">
    <rect class="nomis-plot-frame" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="none" />
    <line class="nomis-grid-line" x1="${xOf(0).toFixed(1)}" y1="${padT}" x2="${xOf(0).toFixed(1)}" y2="${padT + plotH}" />
    <line class="nomis-grid-line" x1="${padL}" y1="${yOf(0).toFixed(1)}" x2="${padL + plotW}" y2="${yOf(0).toFixed(1)}" />
    <line class="nomis-threshold-line" x1="${xOf(-lim).toFixed(1)}" y1="${yOf(-lim).toFixed(1)}" x2="${xOf(lim).toFixed(1)}" y2="${yOf(lim).toFixed(1)}" />
    ${dots}
    <text class="nomis-axis-text" x="${(padL + plotW / 2).toFixed(1)}" y="${size - 8}" text-anchor="middle">Left hemisphere Z-score</text>
    <text class="nomis-axis-text" x="15" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 15 ${(padT + plotH / 2).toFixed(1)})">Right hemisphere Z-score</text>
  </svg>`;
}
