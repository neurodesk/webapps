// Publication-grade and interactive spectrum SVG, standalone matplotlib Python
// script export, 1D MRSI spatial profile SVG, and 2H DMI time-course SVG.
// Pure, zero third-party dependencies, Node + browser safe.

import { coordGaps } from "./lcmodel-io.js";
import { peakMarkersFor } from "./mrsi-analysis.js";
import { drawableSeries, splitAtGaps, tickStep, visibleIndices } from "./spectrum-plot.js";

const escapeXml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const EXPORT_PALETTES = Object.freeze({
  light: Object.freeze({
    bg: "#ffffff",
    axis: "#333333",
    grid: "#e2e6ea",
    text: "#222222",
    muted: "#555555",
    ref: "#7a869a",
    gap: "#f1f3f5",
    data: "#1f2937",
    fit: "#2f6b18",
    background: "#6b7280",
    residual: "#9ca3af",
    metabolite: "#2563eb",
    extra: ["#0f766e", "#b45309", "#7c3aed", "#be123c"],
  }),
  dark: Object.freeze({
    bg: "#141619",
    axis: "#9ca3af",
    grid: "#2a2f37",
    text: "#f3f4f6",
    muted: "#9ca3af",
    ref: "#64748b",
    gap: "#1f242b",
    data: "#e5e7eb",
    fit: "#6ba442",
    background: "#94a3b8",
    residual: "#6b7280",
    metabolite: "#60a5fa",
    extra: ["#2dd4bf", "#f59e0b", "#c084fc", "#fb7185"],
  }),
});

/** Compute plot frame margins for a given canvas size and font size. */
export function plotMargins(fontSize = 11, { hasTitle = false, hasYAxis = true } = {}) {
  return {
    top: hasTitle ? Math.max(30, fontSize * 2.5) : Math.max(16, fontSize * 1.4),
    right: 16,
    bottom: Math.max(38, fontSize * 3.4),
    left: hasYAxis ? Math.max(56, fontSize * 5) : 18,
  };
}

const COUPLED_FIT_KINDS = new Set(["fit", "background", "residual"]);

/**
 * Optionally normalize series amplitudes so each independent spectrum (together
 * with its coupled fit, baseline, and residual curves) matches the first
 * spectrum's visible peak ("MATCH PEAKS"). Returns `{ series, factors }`.
 */
export function applyMatchPeaks(ppm, series, [hi, lo]) {
  if (!series?.length) return { series: [], factors: [] };
  const peakOf = (s) => {
    const ax = s.ppm ?? ppm;
    let best = 0;
    for (let k = 0; k < s.values.length; k += 1) {
      const p = ax[k];
      if (p < lo || p > hi) continue;
      const v = Math.abs(s.values[k]);
      if (Number.isFinite(v) && v > best) best = v;
    }
    return best;
  };
  // Assign each trace to a spectrum group so a data trace and its associated fit,
  // baseline, and residual always share one scale factor.
  const groupKeys = [];
  let implicitGroup = -1;
  for (let idx = 0; idx < series.length; idx += 1) {
    const s = series[idx];
    if (s.group != null) {
      groupKeys.push(`g:${s.group}`);
    } else if (!COUPLED_FIT_KINDS.has(s.kind) || implicitGroup < 0) {
      implicitGroup += 1;
      groupKeys.push(`i:${implicitGroup}`);
    } else {
      groupKeys.push(`i:${implicitGroup}`);
    }
  }
  const groupPrimary = new Map();
  for (let idx = 0; idx < series.length; idx += 1) {
    const g = groupKeys[idx];
    if (!groupPrimary.has(g)) {
      groupPrimary.set(g, series[idx]);
    } else if (!COUPLED_FIT_KINDS.has(series[idx].kind) && COUPLED_FIT_KINDS.has(groupPrimary.get(g).kind)) {
      groupPrimary.set(g, series[idx]);
    }
  }
  const firstGroup = groupKeys[0];
  const refPeak = peakOf(groupPrimary.get(firstGroup));
  if (!(refPeak > 0)) return { series, factors: series.map(() => 1) };

  const groupFactor = new Map([[firstGroup, 1]]);
  for (const [g, primary] of groupPrimary.entries()) {
    if (g === firstGroup) continue;
    const pk = peakOf(primary);
    groupFactor.set(g, pk > 1e-18 ? refPeak / pk : 1);
  }

  const factors = [];
  const scaled = series.map((s, idx) => {
    const g = groupKeys[idx];
    const f = groupFactor.get(g) ?? 1;
    factors.push(f);
    if (Math.abs(f - 1) <= 1e-12) return s;
    const isPrimary = groupPrimary.get(g) === s;
    return {
      ...s,
      label: isPrimary && Math.abs(f - 1) > 0.01 ? `${s.label} (×${f.toPrecision(3)})` : s.label,
      values: Array.from(s.values, (v) => v * f),
      ...(s.offset != null ? { offset: s.offset * f } : {}),
    };
  });
  return { series: scaled, factors };
}

/**
 * Compute visible y-range across series, honoring explicit `yRange` or
 * phase-invariant `stableYMax` (`[-max|z|, +max|z|]`).
 */
export function computePlotYRange(ppm, series, [hi, lo], { yRange = null, stableYMax = null } = {}) {
  if (Array.isArray(yRange) && yRange.length === 2 && Number.isFinite(yRange[0]) && Number.isFinite(yRange[1]) && yRange[1] > yRange[0]) {
    return [yRange[0], yRange[1]];
  }
  if (Number.isFinite(stableYMax) && stableYMax > 0) {
    return [-stableYMax * 1.06, stableYMax * 1.06];
  }
  let ymin = Infinity;
  let ymax = -Infinity;
  for (const s of series) {
    const ax = s.ppm ?? ppm;
    const off = s.offset ?? 0;
    for (let k = 0; k < s.values.length; k += 1) {
      const p = ax[k];
      if (p < lo || p > hi) continue;
      const v = s.values[k] + off;
      if (!Number.isFinite(v)) continue;
      if (v < ymin) ymin = v;
      if (v > ymax) ymax = v;
    }
  }
  if (!Number.isFinite(ymin) || !Number.isFinite(ymax) || !(ymax > ymin)) {
    return [-1, 1];
  }
  const pad = (ymax - ymin) * 0.06;
  return [ymin - pad, ymax + pad];
}

function fmtTick(v) {
  if (Math.abs(v) < 1e-12) return "0";
  const a = Math.abs(v);
  if (a >= 1e4 || a < 1e-2) return v.toExponential(1);
  return Number(v.toPrecision(3)).toString();
}

function strokeColorFor(kind, idx, palette) {
  if (palette[kind]) return palette[kind];
  return palette.extra[idx % palette.extra.length];
}

function dashFor(kind, lw) {
  if (kind === "background") return [4 * lw, 3 * lw];
  if (kind === "residual") return [2 * lw, 2 * lw];
  return null;
}

/**
 * Render an interactive or publication-ready spectrum SVG.
 * When `standalone` is false (default for live UI), strokes/text use CSS classes
 * (respecting app theme tokens); when `standalone` is true, explicit theme colors
 * and background are embedded for direct `.svg` download and PNG rasterization.
 */
function ppmMinMax(ppm) {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < ppm.length; i += 1) {
    const v = ppm[i];
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return Number.isFinite(lo) && Number.isFinite(hi) ? [lo, hi] : [0, 1];
}

export function renderSpectrumSvg({
  ppm,
  series,
  range,
  yRange = null,
  stableYMax = null,
  gaps = [],
  width = 800,
  height = 300,
  title = "",
  showLegend = true,
  showRefs = false,
  nucleus = "1H",
  refs = null,
  showZeroLine = false,
  matchPeaks = false,
  lineWidth = 1,
  fontSize = 11,
  theme = "light",
  standalone = false,
  markerPpm = null,
  bandPpm = null,
  ariaLabel = "MR spectrum",
}) {
  const [ppmLoVal, ppmHiVal] = ppmMinMax(ppm);
  let [hi, lo] = range
    ? [Math.max(range[0], range[1]), Math.min(range[0], range[1])]
    : [ppmHiVal, ppmLoVal];
  const midPpm = 0.5 * (hi + lo);
  const minPpmSpan = Math.max(1e-4, Math.abs(midPpm) * 1e-9);
  if (!(hi - lo >= minPpmSpan)) {
    hi = midPpm + 0.5 * minPpmSpan;
    lo = midPpm - 0.5 * minPpmSpan;
  }

  series = drawableSeries(series, ppm);
  const activeSeries = matchPeaks ? applyMatchPeaks(ppm, series, [hi, lo]).series : series;
  const [ymin, ymax] = computePlotYRange(ppm, activeSeries, [hi, lo], { yRange, stableYMax });
  const margin = plotMargins(fontSize, { hasTitle: Boolean(title), hasYAxis: standalone });
  const plotW = Math.max(40, width - margin.left - margin.right);
  const plotH = Math.max(40, height - margin.top - margin.bottom);
  const x = (p) => margin.left + ((hi - p) / Math.max(1e-9, hi - lo)) * plotW;
  const y = (v) => margin.top + (1 - (v - ymin) / Math.max(1e-18, ymax - ymin)) * plotH;
  const pal = EXPORT_PALETTES[theme] ?? EXPORT_PALETTES.light;
  const parts = [];

  if (standalone) {
    parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${pal.bg}"/>`);
  }
  if (title) {
    parts.push(
      standalone
        ? `<text x="${margin.left}" y="${Math.max(14, margin.top - 10)}" fill="${pal.text}" font-size="${fontSize + 1}" font-weight="600" font-family="Inter, system-ui, sans-serif">${escapeXml(title)}</text>`
        : `<text class="lcm-label" x="${margin.left}" y="${Math.max(14, margin.top - 8)}">${escapeXml(title)}</text>`,
    );
  }

  // Shaded excluded PPMGAP regions
  for (const gap of gaps) {
    const left = Math.min(gap.hi, hi);
    const right = Math.max(gap.lo, lo);
    if (!(left > right)) continue;
    const gx = x(left);
    const gw = x(right) - gx;
    parts.push(
      standalone
        ? `<rect x="${gx.toFixed(1)}" y="${margin.top}" width="${gw.toFixed(1)}" height="${plotH}" fill="${pal.gap}"/>`
        : `<rect class="lcm-gap" x="${gx.toFixed(1)}" y="${margin.top}" width="${gw.toFixed(1)}" height="${plotH}"><title>Left out of the fit</title></rect>`,
    );
  }

  // Highlighted ppm band selection (interactive mode only)
  if (!standalone && Array.isArray(bandPpm) && bandPpm.length === 2) {
    const bHi = Math.min(hi, Math.max(bandPpm[0], bandPpm[1]));
    const bLo = Math.max(lo, Math.min(bandPpm[0], bandPpm[1]));
    if (bHi > bLo) {
      const bx = x(bHi);
      const bw = Math.max(2, x(bLo) - bx);
      parts.push(`<rect class="lcm-gap" x="${bx.toFixed(1)}" y="${margin.top}" width="${bw.toFixed(1)}" height="${plotH}" opacity="0.75"/>`);
    }
  }

  // X grid & ticks (decreasing ppm)
  const xStep = tickStep(hi - lo, Math.max(4, Math.round(plotW / 90)));
  if (xStep > 0 && Number.isFinite(xStep)) {
    let t = Math.ceil(lo / xStep) * xStep;
    for (let iter = 0; t <= hi + xStep * 1e-6 && iter < 100; iter += 1) {
      const tx = x(t).toFixed(1);
      parts.push(
        standalone
          ? `<line x1="${tx}" x2="${tx}" y1="${margin.top}" y2="${margin.top + plotH}" stroke="${pal.grid}" stroke-dasharray="2 4"/>`
          : `<line class="lcm-grid" x1="${tx}" x2="${tx}" y1="${margin.top}" y2="${margin.top + plotH}"/>`,
      );
      parts.push(
        standalone
          ? `<text x="${tx}" y="${margin.top + plotH + fontSize + 4}" text-anchor="middle" fill="${pal.muted}" font-size="${fontSize}" font-family="Inter, system-ui, sans-serif">${Number(t.toFixed(3))}</text>`
          : `<text x="${tx}" y="${margin.top + plotH + 14}" text-anchor="middle">${Number(t.toFixed(3))}</text>`,
      );
      const nextT = t + xStep;
      if (!(nextT > t)) break;
      t = nextT;
    }
  }

  // Optional Y ticks (for standalone publication SVG)
  if (standalone) {
    const yStep = tickStep(ymax - ymin, 5);
    if (yStep > 0 && Number.isFinite(yStep)) {
      let t = Math.ceil(ymin / yStep) * yStep;
      for (let iter = 0; t <= ymax + yStep * 1e-6 && iter < 100; iter += 1) {
        const ty = y(t).toFixed(1);
        parts.push(`<line x1="${margin.left}" x2="${margin.left + plotW}" y1="${ty}" y2="${ty}" stroke="${pal.grid}" stroke-dasharray="2 4"/>`);
        parts.push(`<text x="${margin.left - 6}" y="${(Number(ty) + fontSize * 0.35).toFixed(1)}" text-anchor="end" fill="${pal.muted}" font-size="${fontSize}" font-family="Inter, system-ui, sans-serif">${escapeXml(fmtTick(t))}</text>`);
        const nextT = t + yStep;
        if (!(nextT > t)) break;
        t = nextT;
      }
    }
  }

  // Zero line
  if (showZeroLine && ymin <= 0 && ymax >= 0) {
    const zy = y(0).toFixed(1);
    parts.push(
      standalone
        ? `<line x1="${margin.left}" x2="${margin.left + plotW}" y1="${zy}" y2="${zy}" stroke="${pal.ref}" stroke-dasharray="4 3"/>`
        : `<line class="lcm-axis" x1="${margin.left}" x2="${margin.left + plotW}" y1="${zy}" y2="${zy}" stroke-dasharray="4 3"/>`,
    );
  }

  // Nucleus peak reference lines (REFS)
  if (showRefs) {
    const markers = refs ?? peakMarkersFor(nucleus);
    for (const m of markers) {
      if (m.ppm < lo || m.ppm > hi) continue;
      const mx = x(m.ppm).toFixed(1);
      parts.push(
        standalone
          ? `<line x1="${mx}" x2="${mx}" y1="${margin.top}" y2="${margin.top + plotH}" stroke="${pal.ref}" stroke-width="0.9" stroke-dasharray="3 3"/>`
          : `<line class="lcm-grid" x1="${mx}" x2="${mx}" y1="${margin.top}" y2="${margin.top + plotH}"/>`,
      );
      parts.push(
        standalone
          ? `<text x="${mx}" y="${margin.top + fontSize + 1}" text-anchor="middle" fill="${pal.ref}" font-size="${Math.max(8, fontSize - 2)}" font-family="Inter, system-ui, sans-serif">${escapeXml(m.label)}</text>`
          : `<text class="lcm-label" x="${mx}" y="${margin.top + 11}" text-anchor="middle">${escapeXml(m.label)}</text>`,
      );
    }
  }

  // Interactive ppm point cursor
  if (!standalone && Number.isFinite(markerPpm) && markerPpm >= lo && markerPpm <= hi) {
    const mx = x(markerPpm).toFixed(1);
    parts.push(`<line class="lcm-fit" x1="${mx}" x2="${mx}" y1="${margin.top}" y2="${margin.top + plotH}" stroke-dasharray="3 2"/>`);
  }

  // Axes & axis label
  parts.push(
    standalone
      ? `<line x1="${margin.left}" x2="${margin.left + plotW}" y1="${margin.top + plotH}" y2="${margin.top + plotH}" stroke="${pal.axis}"/>`
      : `<line class="lcm-axis" x1="${margin.left}" x2="${margin.left + plotW}" y1="${margin.top + plotH}" y2="${margin.top + plotH}"/>`,
  );
  if (standalone) {
    parts.push(`<line x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${margin.top + plotH}" stroke="${pal.axis}"/>`);
  }
  parts.push(
    standalone
      ? `<text x="${(margin.left + plotW / 2).toFixed(1)}" y="${height - 6}" text-anchor="middle" fill="${pal.text}" font-size="${fontSize}" font-family="Inter, system-ui, sans-serif">Chemical shift (ppm)</text>`
      : `<text x="${(margin.left + plotW / 2).toFixed(1)}" y="${height - 4}" text-anchor="middle">Chemical shift (ppm)</text>`,
  );

  // Traces
  activeSeries.forEach((s, j) => {
    const ax = s.ppm ?? ppm;
    const off = s.offset ?? 0;
    const idx = visibleIndices(ax, s.values, lo, hi);
    const runs = splitAtGaps(ax, idx, s.values);
    const baseLw = s.kind === "fit" ? 1.5 : s.kind === "residual" ? 0.9 : 1.1;
    const lw = (baseLw * lineWidth).toFixed(2);
    const dash = dashFor(s.kind, lineWidth);
    const dashAttr = dash ? ` stroke-dasharray="${dash.map((v) => v.toFixed(1)).join(" ")}"` : "";
    for (const run of runs) {
      if (run.length < 2) continue;
      const pts = run.map((i) => `${x(ax[idx[i]]).toFixed(1)},${y(s.values[idx[i]] + off).toFixed(1)}`).join(" ");
      if (standalone) {
        const stroke = strokeColorFor(s.kind, j, pal);
        parts.push(`<polyline fill="none" stroke="${stroke}" stroke-width="${lw}" stroke-linejoin="round"${dashAttr} points="${pts}"/>`);
      } else {
        parts.push(`<polyline class="lcm-${escapeXml(s.kind)}" points="${pts}"><title>${escapeXml(s.label)}</title></polyline>`);
      }
    }
  });

  // In-plot legend
  if (showLegend && activeSeries.length > 0) {
    let lx = margin.left + 8;
    const ly = margin.top + (showRefs ? fontSize + 14 : 12);
    activeSeries.forEach((s, j) => {
      const text = s.label || s.kind;
      const itemW = 22 + text.length * (fontSize * 0.58) + 10;
      if (lx + itemW > margin.left + plotW) return;
      if (standalone) {
        const stroke = strokeColorFor(s.kind, j, pal);
        const dash = dashFor(s.kind, lineWidth);
        const dashAttr = dash ? ` stroke-dasharray="${dash.map((v) => v.toFixed(1)).join(" ")}"` : "";
        parts.push(`<line x1="${lx}" x2="${lx + 14}" y1="${ly - 3}" y2="${ly - 3}" stroke="${stroke}" stroke-width="${(1.5 * lineWidth).toFixed(1)}"${dashAttr}/>`);
        parts.push(`<text x="${lx + 18}" y="${ly}" fill="${pal.text}" font-size="${Math.max(9, fontSize - 1)}" font-family="Inter, system-ui, sans-serif">${escapeXml(text)}</text>`);
      } else {
        parts.push(`<line class="lcm-${escapeXml(s.kind)}" x1="${lx}" x2="${lx + 14}" y1="${ly - 3}" y2="${ly - 3}"/>`);
        parts.push(`<text class="lcm-label" x="${lx + 18}" y="${ly}">${escapeXml(text)}</text>`);
      }
      lx += itemW;
    });
  }

  const xmlns = standalone ? ' xmlns="http://www.w3.org/2000/svg"' : "";
  return {
    svg: `<svg${xmlns} class="lcm-plot" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(ariaLabel)}">${parts.join("")}</svg>`,
    bounds: { width, height, margin, plotW, plotH, hi, lo, ymin, ymax },
  };
}

// ---------------------------------------------------------------------------
// Standalone matplotlib Python figure export
// ---------------------------------------------------------------------------

function pyStr(s) {
  return JSON.stringify(String(s));
}

function pyNum(v) {
  return Number.isFinite(v) ? Number(v.toPrecision(7)).toString() : "float('nan')";
}

function pyArray(values, indent = "    ") {
  const rows = [];
  for (let i = 0; i < values.length; i += 10) {
    rows.push(Array.from(values.slice(i, i + 10), pyNum).join(", "));
  }
  return rows.length ? `[\n${rows.map((r) => `${indent}    ${r},`).join("\n")}\n${indent}]` : "[]";
}

/**
 * Generate a standalone runnable Python/matplotlib script reproducing the
 * currently displayed spectrum, ppm window, y-limits, markers, and styling.
 */
export function renderSpectrumPython({
  ppm,
  series,
  range,
  yRange = null,
  stableYMax = null,
  title = "MR Spectrum",
  showLegend = true,
  showRefs = false,
  nucleus = "1H",
  refs = null,
  showZeroLine = false,
  matchPeaks = false,
  lineWidth = 1,
  fontSize = 11,
  theme = "light",
  filename = "spectrum.py",
}) {
  const [ppmLoVal, ppmHiVal] = ppmMinMax(ppm);
  let [hi, lo] = range
    ? [Math.max(range[0], range[1]), Math.min(range[0], range[1])]
    : [ppmHiVal, ppmLoVal];
  const midPpm = 0.5 * (hi + lo);
  const minPpmSpan = Math.max(1e-4, Math.abs(midPpm) * 1e-9);
  if (!(hi - lo >= minPpmSpan)) {
    hi = midPpm + 0.5 * minPpmSpan;
    lo = midPpm - 0.5 * minPpmSpan;
  }
  series = drawableSeries(series, ppm);
  const activeSeries = matchPeaks ? applyMatchPeaks(ppm, series, [hi, lo]).series : series;
  const [ymin, ymax] = computePlotYRange(ppm, activeSeries, [hi, lo], { yRange, stableYMax });
  const pal = EXPORT_PALETTES[theme] ?? EXPORT_PALETTES.light;
  const stem = filename.replace(/\.py$/i, "");

  const tracesPy = activeSeries.map((s, j) => {
    const ax = s.ppm ?? ppm;
    const off = s.offset ?? 0;
    const gaps = coordGaps(ax);
    const px = [];
    const py = [];
    let prevPpm = null;
    for (let k = 0; k < ax.length; k += 1) {
      const p = ax[k];
      if (p < lo || p > hi) continue;
      if (prevPpm !== null && gaps.some((g) => Math.min(prevPpm, p) <= g.lo && Math.max(prevPpm, p) >= g.hi)) {
        px.push(NaN);
        py.push(NaN);
      }
      px.push(p);
      py.push(s.values[k] + off);
      prevPpm = p;
    }
    const baseLw = (s.kind === "fit" ? 1.5 : s.kind === "residual" ? 0.9 : 1.1) * lineWidth * 0.75;
    const dash = dashFor(s.kind, lineWidth);
    return [
      "    dict(",
      `        label=${pyStr(s.label || s.kind)},`,
      `        color=${pyStr(strokeColorFor(s.kind, j, pal))},`,
      `        linewidth=${baseLw.toFixed(2)},`,
      `        dashes=${dash ? `(${dash.map((v) => (v * 0.75).toFixed(2)).join(", ")})` : "None"},`,
      `        ppm=${pyArray(px, "        ")},`,
      `        y=${pyArray(py, "        ")},`,
      "    ),",
    ].join("\n");
  });

  const markers = showRefs
    ? (refs ?? peakMarkersFor(nucleus)).filter((m) => m.ppm >= lo && m.ppm <= hi)
    : [];
  const markersPy = markers.map((m) => `    (${m.ppm}, ${pyStr(m.label)}),`).join("\n");

  const safeStem = String(stem ?? "spectrum").replace(/[\r\n\0]+/g, " ").trim() || "spectrum";
  return [
    "#!/usr/bin/env python3",
    `# Reproducible MR-spectroscopy figure exported from Neurodesk (${safeStem})`,
    "import matplotlib.pyplot as plt",
    "",
    `TITLE = ${pyStr(title)}`,
    `PPM_RANGE = (${pyNum(hi)}, ${pyNum(lo)})`,
    `Y_RANGE = (${pyNum(ymin)}, ${pyNum(ymax)})`,
    `BG = ${pyStr(pal.bg)}`,
    `FG = ${pyStr(pal.text)}`,
    `MUTED = ${pyStr(pal.muted)}`,
    `GRID = ${pyStr(pal.grid)}`,
    `REF_COLOR = ${pyStr(pal.ref)}`,
    `FONT_SIZE = ${(fontSize * 0.75).toFixed(1)}`,
    `SHOW_LEGEND = ${showLegend ? "True" : "False"}`,
    `SHOW_ZERO = ${showZeroLine ? "True" : "False"}`,
    `REFS = [\n${markersPy}\n]`,
    "TRACES = [",
    ...tracesPy,
    "]",
    "",
    "fig, ax = plt.subplots(figsize=(9, 4.5), dpi=150)",
    "fig.patch.set_facecolor(BG)",
    "ax.set_facecolor(BG)",
    "ax.grid(True, linestyle=(0, (2, 4)), color=GRID, linewidth=0.7)",
    "if SHOW_ZERO:",
    "    ax.axhline(0.0, color=REF_COLOR, linestyle='--', linewidth=0.8)",
    "for ppm_val, label in REFS:",
    "    ax.axvline(ppm_val, color=REF_COLOR, linestyle=':', linewidth=0.9)",
    "    ax.text(ppm_val, Y_RANGE[1], f' {label}', color=REF_COLOR, fontsize=max(7, FONT_SIZE - 1), va='top', ha='center')",
    "for tr in TRACES:",
    "    kw = dict(color=tr['color'], linewidth=tr['linewidth'], label=tr['label'])",
    "    if tr['dashes'] is not None:",
    "        kw['dashes'] = tr['dashes']",
    "    ax.plot(tr['ppm'], tr['y'], **kw)",
    "ax.set_xlim(PPM_RANGE)",
    "ax.set_ylim(Y_RANGE)",
    "ax.set_xlabel('Chemical shift (ppm)', color=FG, fontsize=FONT_SIZE)",
    "ax.set_title(TITLE, color=FG, fontsize=FONT_SIZE + 1, loc='left')",
    "ax.tick_params(colors=MUTED, labelsize=FONT_SIZE)",
    "for spine in ax.spines.values():",
    "    spine.set_color(MUTED)",
    "if SHOW_LEGEND and TRACES:",
    "    leg = ax.legend(frameon=False, fontsize=max(7, FONT_SIZE - 0.5))",
    "    for text in leg.get_texts():",
    "        text.set_color(FG)",
    "fig.tight_layout()",
    `fig.savefig(${pyStr(`${stem}.png`)}, dpi=300, facecolor=BG)`,
    "plt.show()",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// 1D Spatial Profile SVG & 2H DMI Time-Course SVG
// ---------------------------------------------------------------------------

export function renderProfileSvg(profile, { title = "", unitLabel = "", width = 560, height = 160 } = {}) {
  const margin = { top: 20, right: 16, bottom: 32, left: 48 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const finite = [];
  for (let i = 0; i < profile.values.length; i += 1) {
    const v = profile.values[i];
    if (!Number.isFinite(v)) continue;
    const sd = Number.isFinite(profile.sds?.[i]) ? profile.sds[i] : 0;
    finite.push(v - sd, v + sd);
  }
  const xmin = Math.min(...profile.positions);
  const xmax = Math.max(...profile.positions);
  const xSpan = Math.max(1e-6, xmax - xmin);
  let ymin = finite.length ? Math.min(...finite) : 0;
  let ymax = finite.length ? Math.max(...finite) : 1;
  if (!(ymax > ymin)) { ymin -= 1; ymax += 1; }
  const yPad = (ymax - ymin) * 0.08;
  ymin -= yPad;
  ymax += yPad;
  const sx = (p) => margin.left + ((p - xmin) / xSpan) * plotW;
  const sy = (v) => margin.top + (1 - (v - ymin) / (ymax - ymin)) * plotH;

  const parts = [];
  if (title) parts.push(`<text class="lcm-label" x="${margin.left}" y="13">${escapeXml(title)}</text>`);
  parts.push(`<line class="lcm-axis" x1="${margin.left}" x2="${margin.left + plotW}" y1="${margin.top + plotH}" y2="${margin.top + plotH}"/>`);
  parts.push(`<line class="lcm-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${margin.top + plotH}"/>`);
  parts.push(`<text x="${(margin.left + plotW / 2).toFixed(1)}" y="${height - 4}" text-anchor="middle">${escapeXml(`${profile.axisLabel} (mm)`)}</text>`);
  parts.push(`<text x="${margin.left - 6}" y="${margin.top + 8}" text-anchor="end">${escapeXml(fmtTick(ymax))}</text>`);
  parts.push(`<text x="${margin.left - 6}" y="${margin.top + plotH}" text-anchor="end">${escapeXml(fmtTick(ymin))}</text>`);
  if (unitLabel) parts.push(`<text x="${margin.left + plotW}" y="13" text-anchor="end">${escapeXml(unitLabel)}</text>`);

  if (Number.isFinite(profile.markerPos)) {
    const mx = sx(profile.markerPos).toFixed(1);
    parts.push(`<line class="lcm-grid" x1="${mx}" x2="${mx}" y1="${margin.top}" y2="${margin.top + plotH}"/>`);
  }

  // Split contiguous finite segments
  let seg = [];
  const flush = () => {
    if (seg.length >= 2) parts.push(`<polyline class="lcm-fit" points="${seg.join(" ")}"/>`);
    seg = [];
  };
  for (let i = 0; i < profile.positions.length; i += 1) {
    const v = profile.values[i];
    if (!Number.isFinite(v)) { flush(); continue; }
    const px = sx(profile.positions[i]);
    const py = sy(v);
    seg.push(`${px.toFixed(1)},${py.toFixed(1)}`);
    if (Number.isFinite(profile.sds?.[i]) && profile.sds[i] > 0) {
      const yLo = sy(v - profile.sds[i]).toFixed(1);
      const yHi = sy(v + profile.sds[i]).toFixed(1);
      parts.push(`<line class="lcm-background" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${yLo}" y2="${yHi}"/>`);
    }
    parts.push(`<circle class="lcm-point-fit" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="2.6"><title>${profile.positions[i].toFixed(1)} mm: ${fmtTick(v)}</title></circle>`);
  }
  flush();

  return `<svg class="lcm-plot" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title || "1D MRSI spatial profile")}">${parts.join("")}</svg>`;
}

export function renderDmiTimeCourseSvg(tc, { activeRep = 0, width = 560, height = 180 } = {}) {
  const margin = { top: 24, right: 16, bottom: 32, left: 48 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const finite = tc.values.flat().filter(Number.isFinite);
  const xmin = Math.min(...tc.x);
  const xmax = Math.max(...tc.x);
  const xSpan = Math.max(1e-6, xmax - xmin);
  let ymin = finite.length ? Math.min(...finite, 0) : 0;
  let ymax = finite.length ? Math.max(...finite) : 1;
  if (!(ymax > ymin)) { ymin -= 1; ymax += 1; }
  const yPad = (ymax - ymin) * 0.08;
  ymin -= yPad;
  ymax += yPad;
  const sx = (p) => margin.left + ((p - xmin) / xSpan) * plotW;
  const sy = (v) => margin.top + (1 - (v - ymin) / (ymax - ymin)) * plotH;

  const kinds = ["fit", "data", "background", "residual"];
  const parts = [];
  parts.push(`<line class="lcm-axis" x1="${margin.left}" x2="${margin.left + plotW}" y1="${margin.top + plotH}" y2="${margin.top + plotH}"/>`);
  parts.push(`<line class="lcm-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${margin.top + plotH}"/>`);
  parts.push(`<text x="${(margin.left + plotW / 2).toFixed(1)}" y="${height - 4}" text-anchor="middle">${escapeXml(tc.xLabel)}</text>`);
  parts.push(`<text x="${margin.left - 6}" y="${margin.top + 8}" text-anchor="end">${escapeXml(fmtTick(ymax))}</text>`);
  parts.push(`<text x="${margin.left - 6}" y="${margin.top + plotH}" text-anchor="end">${escapeXml(fmtTick(ymin))}</text>`);

  if (activeRep >= 0 && activeRep < tc.x.length) {
    const rx = sx(tc.x[activeRep]).toFixed(1);
    parts.push(`<line class="lcm-grid" x1="${rx}" x2="${rx}" y1="${margin.top}" y2="${margin.top + plotH}"/>`);
  }

  tc.peaks.forEach((pk, pIdx) => {
    const kind = kinds[pIdx % kinds.length];
    const pts = [];
    for (let r = 0; r < tc.x.length; r += 1) {
      const v = tc.values[r]?.[pIdx];
      if (!Number.isFinite(v)) continue;
      const px = sx(tc.x[r]).toFixed(1);
      const py = sy(v).toFixed(1);
      pts.push(`${px},${py}`);
      parts.push(`<circle class="lcm-point-fit" cx="${px}" cy="${py}" r="2.5"><title>${escapeXml(pk.label)}: ${fmtTick(v)}</title></circle>`);
    }
    if (pts.length >= 2) parts.push(`<polyline class="lcm-${kind}" points="${pts.join(" ")}"/>`);
    const lx = margin.left + pIdx * 72;
    parts.push(`<line class="lcm-${kind}" x1="${lx}" x2="${lx + 12}" y1="12" y2="12"/>`);
    parts.push(`<text class="lcm-label" x="${lx + 16}" y="15">${escapeXml(pk.label)}</text>`);
  });

  return `<svg class="lcm-plot" viewBox="0 0 ${width} ${height}" role="img" aria-label="2H DMI peak integral time course">${parts.join("")}</svg>`;
}
