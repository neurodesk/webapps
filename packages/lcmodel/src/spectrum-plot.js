// Spectra as SVG markup, ppm decreasing to the right as MRS convention has it.
// Pure: numbers and fixed labels in, a string out, so scaling is Node-tested
// and no file content reaches the markup unescaped.

import { coordGaps } from "./lcmodel-io.js";

const WIDTH = 800;
const MARGIN = { top: 12, right: 16, bottom: 34, left: 16 };

const escapeXml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Round step for about `count` ticks across `span`: 1, 2 or 5 times a power of ten. */
export function tickStep(span, count = 8) {
  if (!(span > 0 && Number.isFinite(span)) || !(count > 0)) return 0;
  const raw = span / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  const step = (unit >= Math.sqrt(50) ? 10 : unit >= Math.sqrt(10) ? 5 : unit >= Math.sqrt(2) ? 2 : 1) * power;
  return Number.isFinite(step) && step > 0 ? step : 0;
}

/**
 * Keep the points with lo <= ppm <= hi, and thin them to at most `max`
 * (min/max per bucket, so peaks survive).
 */
export function visibleIndices(ppm, values, lo, hi, max = 1600) {
  const idx = [];
  for (let k = 0; k < ppm.length; k += 1) if (ppm[k] >= lo && ppm[k] <= hi) idx.push(k);
  if (idx.length <= max) return idx;
  const bucket = Math.ceil(idx.length / (max / 2));
  const kept = [];
  for (let b = 0; b < idx.length; b += bucket) {
    const slice = idx.slice(b, b + bucket);
    let lo2 = slice[0];
    let hi2 = slice[0];
    let hasFinite = Number.isFinite(values[lo2]);
    for (const k of slice) {
      const v = values[k];
      if (!Number.isFinite(v)) continue;
      if (!hasFinite) {
        lo2 = k;
        hi2 = k;
        hasFinite = true;
      } else {
        if (v < values[lo2]) lo2 = k;
        if (v > values[hi2]) hi2 = k;
      }
    }
    kept.push(...(lo2 < hi2 ? [lo2, hi2] : lo2 === hi2 ? [lo2] : [hi2, lo2]));
  }
  return kept;
}

/**
 * Positions in `idx` grouped into runs that do not cross a gap in the ppm
 * axis: LCModel leaves the excluded window (PPMGAP) out of the .COORD file,
 * and a line drawn across it would look like fitted data.
 */
export function splitAtGaps(ppm, idx, values = null) {
  const gaps = coordGaps(ppm);
  const runs = [];
  let run = [];
  idx.forEach((k, i) => {
    const p = ppm[k];
    const v = values?.[k];
    if (!Number.isFinite(p) || (values && !Number.isFinite(v))) {
      if (run.length) {
        runs.push(run);
        run = [];
      }
      return;
    }
    if (run.length) {
      const [a, b] = [ppm[idx[run[run.length - 1]]], p];
      if (gaps.some((g) => Math.min(a, b) <= g.lo && Math.max(a, b) >= g.hi)) {
        runs.push(run);
        run = [];
      }
    }
    run.push(i);
  });
  if (run.length) runs.push(run);
  return runs;
}

// Only an absent LCModel baseline denotes zero. A missing fit also leaves
// an all-NaN residual, which must not contribute to the scale or legend.
export function drawableSeries(series, ppm) {
  return series
    .map((s) => s.kind === "background" && !s.values.length
      ? { ...s, values: new Float64Array((s.ppm ?? ppm).length) }
      : s)
    .filter((s) => s.values.some(Number.isFinite));
}

/**
 * @param {{
 *   ppm: number[],
 *   series: { values: number[], kind: string, label: string, offset?: number, ppm?: number[] }[],
 *   range?: [number, number],
 *   gaps?: { hi: number, lo: number }[],
 *   height?: number,
 *   ariaLabel: string,
 * }} spec  `kind` selects the stroke style (data, fit, background, residual,
 *   metabolite, reference). Series with an `offset` are drawn shifted up; a
 *   series with its own `ppm` axis is drawn on that. `gaps` are windows left
 *   out of the fit, shaded and labelled.
 */
export function spectrumSvg({ ppm, series, range, gaps = [], height = 420, ariaLabel }) {
  let [hi, lo] = range ?? [Math.max(...ppm), Math.min(...ppm)];
  const midPpm = 0.5 * (hi + lo);
  const minPpmSpan = Math.max(1e-4, Math.abs(midPpm) * 1e-9);
  if (!(hi - lo >= minPpmSpan)) {
    hi = midPpm + 0.5 * minPpmSpan;
    lo = midPpm - 0.5 * minPpmSpan;
  }
  const plotWidth = WIDTH - MARGIN.left - MARGIN.right;
  const plotHeight = height - MARGIN.top - MARGIN.bottom;
  series = drawableSeries(series, ppm);
  const axes = series.map((s) => s.ppm ?? ppm);
  const idx = series.map((s, j) => visibleIndices(axes[j], s.values, lo, hi));
  const shifted = series.map((s, j) => idx[j].map((k) => {
    const v = s.values[k];
    return Number.isFinite(v) ? v + (s.offset ?? 0) : NaN;
  }));
  const all = shifted.flat().filter(Number.isFinite);
  let ymin = all.length ? Math.min(...all) : 0;
  let ymax = all.length ? Math.max(...all) : 0;
  if (!(ymax > ymin)) {
    ymin -= 1;
    ymax += 1;
  }
  const pad = (ymax - ymin) * 0.04;
  ymin -= pad;
  ymax += pad;
  const x = (p) => (MARGIN.left + ((hi - p) / (hi - lo)) * plotWidth).toFixed(1);
  const y = (v) => (MARGIN.top + (1 - (v - ymin) / (ymax - ymin)) * plotHeight).toFixed(1);
  const parts = [];
  for (const gap of gaps) {
    const left = Math.min(gap.hi, hi);
    const right = Math.max(gap.lo, lo);
    if (!(left > right)) continue;
    const gx = Number(x(left));
    const width = Number(x(right)) - gx;
    parts.push(`<rect class="lcm-gap" x="${gx.toFixed(1)}" y="${MARGIN.top}" width="${width.toFixed(1)}" height="${plotHeight}"><title>Left out of the fit</title></rect>`);
    parts.push(`<text x="${(gx + width / 2).toFixed(1)}" y="${MARGIN.top + 12}" text-anchor="middle">not fitted</text>`);
  }
  const step = tickStep(hi - lo);
  if (step > 0) {
    let t = Math.ceil(lo / step) * step;
    for (let iter = 0; t <= hi + step * 1e-6 && iter < 100; iter += 1) {
      const tx = x(t);
      parts.push(`<line class="lcm-grid" x1="${tx}" x2="${tx}" y1="${MARGIN.top}" y2="${height - MARGIN.bottom}"/>`);
      parts.push(`<text x="${tx}" y="${height - MARGIN.bottom + 14}" text-anchor="middle">${Number(t.toFixed(3))}</text>`);
      const nextT = t + step;
      if (!(nextT > t)) break;
      t = nextT;
    }
  }
  parts.push(`<line class="lcm-axis" x1="${MARGIN.left}" x2="${WIDTH - MARGIN.right}" y1="${height - MARGIN.bottom}" y2="${height - MARGIN.bottom}"/>`);
  parts.push(`<text x="${MARGIN.left + plotWidth / 2}" y="${height - 4}" text-anchor="middle">Chemical shift (ppm)</text>`);
  series.forEach((s, j) => {
    const axis = axes[j];
    for (const run of splitAtGaps(axis, idx[j], s.values)) {
      if (run.length < 2) continue;
      const points = run.map((i) => `${x(axis[idx[j][i]])},${y(shifted[j][i])}`).join(" ");
      parts.push(`<polyline class="lcm-${escapeXml(s.kind)}" points="${points}"><title>${escapeXml(s.label)}</title></polyline>`);
    }
    if (s.kind === "metabolite") {
      let peak = -1;
      for (let i = 0; i < shifted[j].length; i += 1) {
        if (Number.isFinite(shifted[j][i]) && (peak < 0 || shifted[j][i] > shifted[j][peak])) peak = i;
      }
      if (peak >= 0) {
        const tx = Math.min(Math.max(Number(x(axis[idx[j][peak]])), MARGIN.left + 24), WIDTH - MARGIN.right - 24);
        parts.push(`<text class="lcm-label" x="${tx}" y="${Number(y(shifted[j][peak])) - 3}" text-anchor="middle">${escapeXml(s.label)}</text>`);
      }
    }
  });
  return `<svg class="lcm-plot" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="${escapeXml(ariaLabel)}">${parts.join("")}</svg>`;
}

/**
 * The data on one axis, running through the windows left out of the fit
 * where `coord.gaps` carries their data (fillGaps).
 */
function dataAcrossGaps(coord) {
  const ppm = [];
  const values = [];
  coord.ppm.forEach((p, k) => {
    ppm.push(p);
    values.push(coord.data[k]);
    const gap = coord.gaps?.find((g) => g.hi === p && g.ppm);
    if (gap) {
      ppm.push(...gap.ppm);
      values.push(...gap.data);
    }
  });
  return { ppm, values };
}

function finiteMin(arr, fallback = 0) {
  let lo = Infinity;
  for (let i = 0; i < arr.length; i += 1) {
    if (Number.isFinite(arr[i]) && arr[i] < lo) lo = arr[i];
  }
  return Number.isFinite(lo) ? lo : fallback;
}

function finiteMax(arr, fallback = 0) {
  let hi = -Infinity;
  for (let i = 0; i < arr.length; i += 1) {
    if (Number.isFinite(arr[i]) && arr[i] > hi) hi = arr[i];
  }
  return Number.isFinite(hi) ? hi : fallback;
}

/** The LCModel fit: data, fit and baseline, with the residual above. */
export function fitSeries(coord) {
  const residual = coord.data.map((d, k) => (Number.isFinite(d) && Number.isFinite(coord.fit[k]) ? d - coord.fit[k] : NaN));
  const data = dataAcrossGaps(coord);
  const dmax = finiteMax(data.values, 1);
  const dmin = Math.min(finiteMin(data.values, 0), 0);
  const rmin = finiteMin(residual, 0);
  const offset = dmax - rmin + (dmax - dmin) * 0.08;
  return [
    { values: data.values, ppm: data.ppm, kind: "data", label: "Data" },
    { values: coord.fit, kind: "fit", label: "Fit" },
    { values: coord.background, kind: "background", label: "Baseline" },
    { values: residual, kind: "residual", label: "Residual", offset },
  ];
}

/** Each fitted metabolite (curve minus baseline), stacked, largest at the bottom. */
export function metaboliteSeries(coord, { limit = 12 } = {}) {
  const curves = coord.metabolites
    .map((m) => ({ name: m.name, values: m.curve.map((v, k) => (Number.isFinite(v) && Number.isFinite(coord.background[k] ?? 0) ? v - (coord.background[k] ?? 0) : NaN)) }))
    .filter((m) => m.values.some((v) => Number.isFinite(v) && Math.abs(v) > 0))
    .map((m) => ({ ...m, peak: finiteMax(m.values, 0) }))
    .sort((a, b) => b.peak - a.peak)
    .slice(0, limit);
  const gap = Math.max(...curves.map((c) => c.peak), 0) * 0.35;
  let offset = 0;
  return curves.map((c) => {
    const s = { values: c.values, kind: "metabolite", label: c.name, offset };
    offset += c.peak + gap;
    return s;
  });
}
