/**
 * Pure SVG QA chart builders for PhantomKit reports.
 * Uses only CSS classes styled via --nd-color-* tokens (zero hardcoded colour literals).
 */
import { computeErrorBounds } from './stats.js';

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function tickStep(span, count = 4) {
  if (!Number.isFinite(span) || span <= 0) return 1;
  const raw = span / count;
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  return (unit >= Math.sqrt(50) ? 10 : unit >= Math.sqrt(10) ? 5 : unit >= Math.sqrt(2) ? 2 : 1) * power;
}

function buildTicks(low, high, step, maxTicks = 24) {
  if (!Number.isFinite(low) || !Number.isFinite(high) || !Number.isFinite(step) || step <= 0 || high <= low) {
    return [0];
  }
  const count = Math.min(maxTicks, Math.floor((high - low) / step) + 1);
  const actualStep = count >= maxTicks ? (high - low) / Math.max(1, maxTicks - 1) : step;
  const ticks = [];
  for (let i = 0; i <= maxTicks; i += 1) {
    const val = low + i * actualStep;
    if (val > high + actualStep * 0.25) break;
    ticks.push(Math.abs(val) < actualStep * 1e-9 ? 0 : val);
  }
  return ticks.length ? ticks : [low, high];
}

function markerShape(shapeIdx, cx, cy, r, cls, titleText) {
  const title = `<title>${escapeXml(titleText)}</title>`;
  const s = ((shapeIdx % 8) + 8) % 8;
  if (s === 0) {
    return `<circle class="${cls}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}">${title}</circle>`;
  }
  if (s === 1) {
    return `<rect class="${cls}" x="${(cx - r).toFixed(1)}" y="${(cy - r).toFixed(1)}" width="${(r * 2).toFixed(1)}" height="${(r * 2).toFixed(1)}">${title}</rect>`;
  }
  if (s === 2) {
    const pts = `${cx.toFixed(1)},${(cy - r * 1.15).toFixed(1)} ${(cx + r * 1.1).toFixed(1)},${(cy + r).toFixed(1)} ${(cx - r * 1.1).toFixed(1)},${(cy + r).toFixed(1)}`;
    return `<polygon class="${cls}" points="${pts}">${title}</polygon>`;
  }
  if (s === 3) {
    const pts = `${cx.toFixed(1)},${(cy - r * 1.2).toFixed(1)} ${(cx + r * 1.2).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(cy + r * 1.2).toFixed(1)} ${(cx - r * 1.2).toFixed(1)},${cy.toFixed(1)}`;
    return `<polygon class="${cls}" points="${pts}">${title}</polygon>`;
  }
  if (s === 4) {
    // Inverted triangle
    const pts = `${(cx - r * 1.1).toFixed(1)},${(cy - r).toFixed(1)} ${(cx + r * 1.1).toFixed(1)},${(cy - r).toFixed(1)} ${cx.toFixed(1)},${(cy + r * 1.15).toFixed(1)}`;
    return `<polygon class="${cls}" points="${pts}">${title}</polygon>`;
  }
  if (s === 5) {
    // Plus / cross
    const t = r * 0.38;
    const pts = [
      `${(cx - t).toFixed(1)},${(cy - r).toFixed(1)}`,
      `${(cx + t).toFixed(1)},${(cy - r).toFixed(1)}`,
      `${(cx + t).toFixed(1)},${(cy - t).toFixed(1)}`,
      `${(cx + r).toFixed(1)},${(cy - t).toFixed(1)}`,
      `${(cx + r).toFixed(1)},${(cy + t).toFixed(1)}`,
      `${(cx + t).toFixed(1)},${(cy + t).toFixed(1)}`,
      `${(cx + t).toFixed(1)},${(cy + r).toFixed(1)}`,
      `${(cx - t).toFixed(1)},${(cy + r).toFixed(1)}`,
      `${(cx - t).toFixed(1)},${(cy + t).toFixed(1)}`,
      `${(cx - r).toFixed(1)},${(cy + t).toFixed(1)}`,
      `${(cx - r).toFixed(1)},${(cy - t).toFixed(1)}`,
      `${(cx - t).toFixed(1)},${(cy - t).toFixed(1)}`,
    ].join(' ');
    return `<polygon class="${cls}" points="${pts}">${title}</polygon>`;
  }
  if (s === 6) {
    // Pentagon
    const pts = Array.from({ length: 5 }, (_, k) => {
      const a = -Math.PI / 2 + (k * 2 * Math.PI) / 5;
      return `${(cx + Math.cos(a) * r * 1.15).toFixed(1)},${(cy + Math.sin(a) * r * 1.15).toFixed(1)}`;
    }).join(' ');
    return `<polygon class="${cls}" points="${pts}">${title}</polygon>`;
  }
  // 5-point star
  const pts = Array.from({ length: 10 }, (_, k) => {
    const a = -Math.PI / 2 + (k * Math.PI) / 5;
    const rad = k % 2 === 0 ? r * 1.25 : r * 0.52;
    return `${(cx + Math.cos(a) * rad).toFixed(1)},${(cy + Math.sin(a) * rad).toFixed(1)}`;
  }).join(' ');
  return `<polygon class="${cls}" points="${pts}">${title}</polygon>`;
}

/**
 * Render a per-vial measured vs. reference comparison SVG chart.
 * Supports symmetric std or asymmetric { yMin, yMax } error bars,
 * optional fixedYRange (e.g. [0, 1] for FA), and ±10% reference tolerance bands.
 */
export function renderVialComparisonSvg({
  rows,
  secondaryRows = null,
  primaryLabel = 'Measured',
  secondaryLabel = 'Raw',
  referenceByVial = null,
  yLabel = 'Signal',
  title = 'Vial measurements',
  fixedYRange = null,
  showToleranceBands = false,
}) {
  const valid = (rows || []).filter((r) => Number.isFinite(r.value));
  if (!valid.length) {
    return '';
  }
  const secByVial = new Map(
    (secondaryRows || []).filter((r) => Number.isFinite(r.value)).map((r) => [r.vial, r.value]),
  );
  const width = Math.max(420, valid.length * 28 + 80);
  const height = 220;
  const margin = { top: 20, right: 18, bottom: 38, left: 56 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  let low;
  let high;
  let step;
  if (Array.isArray(fixedYRange) && fixedYRange.length === 2 && fixedYRange[1] > fixedYRange[0]) {
    low = fixedYRange[0];
    high = fixedYRange[1];
    step = tickStep(high - low, 4);
  } else {
    const allVals = [];
    for (const r of valid) {
      allVals.push(r.value);
      if (secByVial.has(r.vial)) allVals.push(secByVial.get(r.vial));
      if (Number.isFinite(r.yMin)) allVals.push(r.yMin);
      if (Number.isFinite(r.yMax)) allVals.push(r.yMax);
      if (!Number.isFinite(r.yMin) && !Number.isFinite(r.yMax) && Number.isFinite(r.std)) {
        allVals.push(r.value + r.std, Math.max(0, r.value - r.std));
      }
      const ref = referenceByVial?.[r.vial];
      if (Number.isFinite(ref)) {
        allVals.push(showToleranceBands ? ref * 1.1 : ref);
        if (showToleranceBands) allVals.push(ref * 0.9);
      }
    }
    const minVal = Math.min(0, ...allVals);
    const maxVal = Math.max(...allVals);
    const span = maxVal - minVal;
    if (!Number.isFinite(span)) return '';
    step = tickStep(span || 1, 4);
    low = Math.floor(minVal / step) * step;
    high = Math.ceil(maxVal / step) * step || step;
  }

  const xPos = (idx) => margin.left + ((idx + 0.5) / valid.length) * plotW;
  const yPos = (val) => {
    const clamped = Math.max(low, Math.min(high, val));
    return margin.top + (1 - (clamped - low) / (high - low)) * plotH;
  };

  const parts = [];
  for (const v of buildTicks(low, high, step)) {
    const y = yPos(v).toFixed(1);
    parts.push(`<line class="pk-grid" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(
      `<text class="pk-tick" x="${margin.left - 6}" y="${(yPos(v) + 3).toFixed(1)}" text-anchor="end">${escapeXml(Number(v.toPrecision(4)))}</text>`,
    );
  }
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${width - margin.right}" y1="${height - margin.bottom}" y2="${height - margin.bottom}"/>`);
  parts.push(`<text class="pk-axis-label" transform="translate(14 ${margin.top + plotH / 2}) rotate(-90)" text-anchor="middle">${escapeXml(yLabel)}</text>`);
  parts.push(`<text class="pk-axis-label" x="${margin.left + plotW / 2}" y="${height - 4}" text-anchor="middle">Vial</text>`);

  const barW = Math.max(6, Math.min(18, (plotW / valid.length) * 0.52));
  valid.forEach((row, idx) => {
    const cx = xPos(idx);
    const ref = referenceByVial?.[row.vial];

    if (showToleranceBands && Number.isFinite(ref) && ref > 0) {
      const y10Top = yPos(ref * 1.1);
      const y10Bot = yPos(ref * 0.9);
      parts.push(
        `<rect class="pk-ci" x="${(cx - barW * 0.85).toFixed(1)}" y="${y10Top.toFixed(1)}" width="${(barW * 1.7).toFixed(1)}" height="${Math.max(1, y10Bot - y10Top).toFixed(1)}"><title>${escapeXml(`${row.vial} ±10% reference tolerance`)}</title></rect>`,
      );
    }

    const yVal = yPos(row.value);
    const yZero = yPos(Math.max(low, 0));
    const barTop = Math.min(yVal, yZero);
    const barHeight = Math.max(1, Math.abs(yZero - yVal));
    parts.push(
      `<rect class="pk-bar" x="${(cx - barW / 2).toFixed(1)}" y="${barTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${barHeight.toFixed(1)}"><title>${escapeXml(`${primaryLabel} ${row.vial}: ${row.value.toPrecision(5)}`)}</title></rect>`,
    );

    if (secByVial.has(row.vial)) {
      const secVal = secByVial.get(row.vial);
      const ySec = yPos(secVal).toFixed(1);
      parts.push(
        `<circle class="pk-ref-marker" cx="${cx.toFixed(1)}" cy="${ySec}" r="4"><title>${escapeXml(`${secondaryLabel} ${row.vial}: ${secVal.toPrecision(5)}`)}</title></circle>`,
      );
    }

    const errLo = Number.isFinite(row.yMin)
      ? row.yMin
      : Number.isFinite(row.std) && row.std > 0
        ? Math.max(low, row.value - row.std)
        : null;
    const errHi = Number.isFinite(row.yMax)
      ? row.yMax
      : Number.isFinite(row.std) && row.std > 0
        ? row.value + row.std
        : null;

    if (errLo !== null && errHi !== null && errHi > errLo) {
      const yHi = yPos(errHi).toFixed(1);
      const yLo = yPos(errLo).toFixed(1);
      parts.push(`<line class="pk-err" x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${yHi}" y2="${yLo}"/>`);
      parts.push(`<line class="pk-err" x1="${(cx - 3).toFixed(1)}" x2="${(cx + 3).toFixed(1)}" y1="${yHi}" y2="${yHi}"/>`);
      parts.push(`<line class="pk-err" x1="${(cx - 3).toFixed(1)}" x2="${(cx + 3).toFixed(1)}" y1="${yLo}" y2="${yLo}"/>`);
    }

    if (Number.isFinite(ref)) {
      const yRef = yPos(ref).toFixed(1);
      parts.push(
        `<circle class="pk-ref-marker" cx="${cx.toFixed(1)}" cy="${yRef}" r="4"><title>${escapeXml(`Reference ${row.vial}: ${ref.toPrecision(5)}`)}</title></circle>`,
      );
    }
    parts.push(`<text class="pk-tick" x="${cx.toFixed(1)}" y="${height - margin.bottom + 14}" text-anchor="middle">${escapeXml(row.vial)}</text>`);
  });

  return `<svg class="pk-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title)}">${parts.join('')}</svg>`;
}

/**
 * Render an SVG decay/recovery curve subplot for a single relaxometry vial fit (T1 IR or T2 MESE).
 */
export function renderRelaxometryCurveSvg(fit, { metric = 'T2', xLabel = 'TE (ms)', referenceValue = null } = {}) {
  if (!fit || fit.status !== 'ok' || !fit.points?.x?.length) {
    return '';
  }
  const width = 260;
  const height = 165;
  const margin = { top: 18, right: 12, bottom: 28, left: 42 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const xs = fit.points.x;
  const ys = fit.points.y;
  const stds = fit.points.std || null;
  const xMax = Math.max(...xs, ...(fit.curve?.xFit || [1])) || 1;
  const ciUpperFinite = (fit.curve?.ciUpper || []).filter(Number.isFinite);
  const yPtsMax = ys.map((y, i) => (stds && Number.isFinite(stds[i]) ? y + stds[i] : y));
  const yMax = Math.max(...yPtsMax, ...(fit.curve?.yFit || [1]), ...ciUpperFinite) * 1.12 || 1;
  const xPos = (v) => margin.left + (v / xMax) * plotW;
  const yPos = (v) => margin.top + (1 - Math.max(0, Math.min(yMax, v)) / yMax) * plotH;

  const parts = [];
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${width - margin.right}" y1="${height - margin.bottom}" y2="${height - margin.bottom}"/>`);

  if (fit.curve?.ciLower && fit.curve?.ciUpper) {
    const upperPts = fit.curve.xFit.map((xv, i) => `${xPos(xv).toFixed(1)},${yPos(fit.curve.ciUpper[i]).toFixed(1)}`);
    const lowerPts = fit.curve.xFit
      .map((xv, i) => `${xPos(xv).toFixed(1)},${yPos(fit.curve.ciLower[i]).toFixed(1)}`)
      .reverse();
    parts.push(`<polygon class="pk-ci" points="${[...upperPts, ...lowerPts].join(' ')}"/>`);
  }

  if (fit.curve?.xFit?.length) {
    const linePts = fit.curve.xFit.map((xv, i) => `${xPos(xv).toFixed(1)},${yPos(fit.curve.yFit[i]).toFixed(1)}`).join(' ');
    parts.push(`<polyline class="pk-curve" points="${linePts}"/>`);
  }

  xs.forEach((xv, i) => {
    const cx = xPos(xv);
    const cy = yPos(ys[i]);
    if (stds && Number.isFinite(stds[i]) && stds[i] > 0) {
      const yHi = yPos(ys[i] + stds[i]).toFixed(1);
      const yLo = yPos(Math.max(0, ys[i] - stds[i])).toFixed(1);
      parts.push(`<line class="pk-err" x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${yHi}" y2="${yLo}"/>`);
    }
    parts.push(
      `<circle class="pk-point" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3"><title>${escapeXml(`${xLabel}=${xv}, S=${ys[i].toPrecision(4)}`)}</title></circle>`,
    );
  });

  const val = metric === 'T1' ? fit.T1_ms : fit.T2_ms;
  const refNote = Number.isFinite(referenceValue) ? ` (ref ${referenceValue.toFixed(1)})` : '';
  const caption = `Vial ${fit.vial}: ${metric}=${val.toFixed(1)} ms${refNote} · R²=${(fit.R2 ?? 0).toFixed(3)}`;
  parts.push(`<text class="pk-title" x="${margin.left}" y="12">${escapeXml(caption)}</text>`);
  parts.push(`<text class="pk-axis-label" x="${margin.left + plotW / 2}" y="${height - 4}" text-anchor="middle">${escapeXml(xLabel)}</text>`);

  return `<svg class="pk-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(caption)}">${parts.join('')}</svg>`;
}

/**
 * Render all PVP ADC calibration curves (ADC ×10⁻³ mm²/s vs Temperature °C)
 * with measured vial points and consensus temperature marker overlaid.
 */
export function renderCalibrationCurvesSvg({ formulations, temperatureResult = null, title = 'ADC calibration curves' }) {
  const entries = Object.entries(formulations || {}).filter(([, pts]) => Array.isArray(pts) && pts.length >= 2);
  if (!entries.length) {
    return '';
  }

  const width = 560;
  const height = 240;
  const margin = { top: 20, right: 20, bottom: 38, left: 56 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const allT = [];
  const allD = [];
  for (const [, pts] of entries) {
    for (const p of pts) {
      if (Number.isFinite(p.temperature)) allT.push(p.temperature);
      if (Number.isFinite(p.D_val)) allD.push(p.D_val);
    }
  }
  const estimates = (temperatureResult?.estimates || []).filter((e) => e.status === 'ok' && Number.isFinite(e.temperature));
  for (const e of estimates) {
    allT.push(e.temperature);
    if (Number.isFinite(e.measured)) allD.push(e.measured);
  }

  const tMin = Math.floor(Math.min(...allT) - 1);
  const tMax = Math.ceil(Math.max(...allT) + 1);
  const dMax = Math.ceil((Math.max(...allD) * 1.1) / 0.5) * 0.5 || 2.5;
  const dStep = tickStep(dMax, 4);
  const tStep = tickStep(tMax - tMin || 10, 5);

  const xPos = (t) => margin.left + ((t - tMin) / Math.max(1e-6, tMax - tMin)) * plotW;
  const yPos = (d) => margin.top + (1 - Math.max(0, Math.min(dMax, d)) / dMax) * plotH;

  const parts = [];
  for (const d of buildTicks(0, dMax, dStep)) {
    const y = yPos(d).toFixed(1);
    parts.push(`<line class="pk-grid" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(`<text class="pk-tick" x="${margin.left - 6}" y="${(yPos(d) + 3).toFixed(1)}" text-anchor="end">${escapeXml(Number(d.toPrecision(3)))}</text>`);
  }
  for (const t of buildTicks(Math.ceil(tMin / tStep) * tStep, tMax, tStep)) {
    const x = xPos(t).toFixed(1);
    parts.push(`<line class="pk-grid" x1="${x}" x2="${x}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);
    parts.push(`<text class="pk-tick" x="${x}" y="${height - margin.bottom + 14}" text-anchor="middle">${escapeXml(`${Number(t.toPrecision(3))}°C`)}</text>`);
  }
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${width - margin.right}" y1="${height - margin.bottom}" y2="${height - margin.bottom}"/>`);
  parts.push(`<text class="pk-axis-label" transform="translate(14 ${margin.top + plotH / 2}) rotate(-90)" text-anchor="middle">ADC (×10⁻³ mm²/s)</text>`);
  parts.push(`<text class="pk-axis-label" x="${margin.left + plotW / 2}" y="${height - 4}" text-anchor="middle">Temperature (°C)</text>`);

  const dashPatterns = ['', '4 2', '2 2', '6 2 2 2'];
  entries.forEach(([name, pts], idx) => {
    const sorted = [...pts].filter((p) => Number.isFinite(p.temperature) && Number.isFinite(p.D_val)).sort((a, b) => a.temperature - b.temperature);
    if (sorted.length < 2) return;
    const poly = sorted.map((p) => `${xPos(p.temperature).toFixed(1)},${yPos(p.D_val).toFixed(1)}`).join(' ');
    const dash = dashPatterns[idx % dashPatterns.length];
    const dashAttr = dash ? ` stroke-dasharray="${dash}"` : '';
    parts.push(`<polyline class="pk-curve" points="${poly}"${dashAttr}><title>${escapeXml(name)}</title></polyline>`);
  });

  if (Number.isFinite(temperatureResult?.consensus?.weightedMeanC)) {
    const cx = xPos(temperatureResult.consensus.weightedMeanC).toFixed(1);
    parts.push(
      `<line class="pk-err" x1="${cx}" x2="${cx}" y1="${margin.top}" y2="${height - margin.bottom}" stroke-dasharray="4 3"><title>${escapeXml(`Consensus: ${temperatureResult.consensus.weightedMeanC.toFixed(2)} °C`)}</title></line>`,
    );
  }

  for (const est of estimates) {
    const cx = xPos(est.temperature);
    const cy = yPos(est.measured);
    parts.push(
      `<circle class="pk-ref-marker" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4"><title>${escapeXml(`Vial ${est.vial} (${est.formulation}): ADC=${est.measured.toFixed(3)}, T=${est.temperature.toFixed(2)}°C`)}</title></circle>`,
    );
  }

  return `<svg class="pk-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title)}">${parts.join('')}</svg>`;
}

/**
 * Render a pairwise CNR or per-contrast series SVG chart.
 */
export function renderSeriesLineSvg({
  labels,
  values,
  secondaryValues = null,
  primaryLabel = 'Preprocessed',
  secondaryLabel = 'Raw',
  yLabel = 'CNR',
  title = 'Pairwise CNR across contrasts',
}) {
  const pts = (labels || [])
    .map((label, idx) => ({ label, idx, value: values[idx] }))
    .filter((p) => Number.isFinite(p.value));
  const secPts = Array.isArray(secondaryValues)
    ? (labels || [])
        .map((label, idx) => ({ label, idx, value: secondaryValues[idx] }))
        .filter((p) => Number.isFinite(p.value))
    : [];
  if (!pts.length && !secPts.length) {
    return '';
  }

  const width = Math.max(420, labels.length * 46 + 80);
  const height = 200;
  const margin = { top: 18, right: 18, bottom: 42, left: 56 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const maxVal = Math.max(...pts.map((p) => p.value), ...secPts.map((p) => p.value), 1);
  if (!Number.isFinite(maxVal)) return '';
  const step = tickStep(maxVal, 4);
  const high = Math.ceil(maxVal / step) * step || step;

  const xPos = (idx) => margin.left + ((idx + 0.5) / Math.max(1, labels.length)) * plotW;
  const yPos = (val) => margin.top + (1 - Math.max(0, Math.min(high, val)) / high) * plotH;

  const parts = [];
  for (const v of buildTicks(0, high, step)) {
    const y = yPos(v).toFixed(1);
    parts.push(`<line class="pk-grid" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(`<text class="pk-tick" x="${margin.left - 6}" y="${(yPos(v) + 3).toFixed(1)}" text-anchor="end">${escapeXml(Number(v.toPrecision(4)))}</text>`);
  }
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${width - margin.right}" y1="${height - margin.bottom}" y2="${height - margin.bottom}"/>`);
  parts.push(`<text class="pk-axis-label" transform="translate(14 ${margin.top + plotH / 2}) rotate(-90)" text-anchor="middle">${escapeXml(yLabel)}</text>`);

  if (secPts.length) {
    const secPoly = secPts.map((p) => `${xPos(p.idx).toFixed(1)},${yPos(p.value).toFixed(1)}`).join(' ');
    parts.push(`<polyline class="pk-curve" stroke-dasharray="4 3" points="${secPoly}"/>`);
    for (const p of secPts) {
      const cx = xPos(p.idx);
      const cy = yPos(p.value);
      parts.push(`<circle class="pk-ref-marker" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.5"><title>${escapeXml(`${secondaryLabel} ${p.label}: ${p.value.toFixed(2)}`)}</title></circle>`);
    }
  }

  if (pts.length) {
    const poly = pts.map((p) => `${xPos(p.idx).toFixed(1)},${yPos(p.value).toFixed(1)}`).join(' ');
    parts.push(`<polyline class="pk-curve" points="${poly}"/>`);
    for (const p of pts) {
      const cx = xPos(p.idx);
      const cy = yPos(p.value);
      parts.push(`<circle class="pk-point" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.5"><title>${escapeXml(`${primaryLabel} ${p.label}: ${p.value.toFixed(2)}`)}</title></circle>`);
    }
  }

  (labels || []).forEach((label, idx) => {
    const cx = xPos(idx);
    const shortLbl = label.length > 12 ? `${label.slice(0, 11)}…` : label;
    parts.push(`<text class="pk-tick" x="${cx.toFixed(1)}" y="${height - margin.bottom + 14}" text-anchor="middle">${escapeXml(shortLbl)}</text>`);
  });

  return `<svg class="pk-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title)}">${parts.join('')}</svg>`;
}

/**
 * Render Vendor vs PhantomKit vs Reference per-vial comparison SVG chart
 * with Measure and Error-bar support.
 */
export function renderVendorComparisonSvg(comparison, { measure = 'mean', errMode = 'sd', hiddenLabels = null, hiddenKeys = null } = {}) {
  if (!comparison?.vials?.length) {
    return '';
  }
  const hidden = hiddenKeys instanceof Set ? hiddenKeys : hiddenLabels instanceof Set ? hiddenLabels : new Set(hiddenKeys || hiddenLabels || []);
  const isHidden = (key, label) => hidden.has(key) || (label != null && hidden.has(label));
  const showPk = !isHidden(`${comparison.metric}:PhantomKit`, 'PhantomKit');
  const showRef = !isHidden(`${comparison.metric}:Reference`, 'Reference');
  const vials = comparison.vials;
  const width = Math.max(440, vials.length * 34 + 80);
  const height = 225;
  const margin = { top: 20, right: 18, bottom: 38, left: 56 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const allVals = [];
  const pkBounds = vials.map((v) => {
    if (!showPk) return null;
    const pk = comparison.phantomkitByVial[v];
    if (!pk?.row) return null;
    const b = computeErrorBounds(pk.row, measure, errMode, pk.scale);
    if (Number.isFinite(b.y)) allVals.push(b.y);
    if (Number.isFinite(b.yMin)) allVals.push(b.yMin);
    if (Number.isFinite(b.yMax)) allVals.push(b.yMax);
    return b;
  });
  const vndBounds = comparison.vendors.map((vnd, vIdx) =>
    vials.map((_, idx) => {
      const vndKey = `${comparison.metric}:vendor:${vnd.seriesId || vIdx}`;
      if (isHidden(vndKey, vnd.label)) return null;
      const row = vnd.perVial[idx];
      if (!row?.vendorRow) return null;
      const b = computeErrorBounds(row.vendorRow, measure, errMode, row.vendorScale);
      if (Number.isFinite(b.y)) allVals.push(b.y);
      if (Number.isFinite(b.yMin)) allVals.push(b.yMin);
      if (Number.isFinite(b.yMax)) allVals.push(b.yMax);
      return b;
    }),
  );
  if (showRef) {
    for (const v of vials) {
      const ref = comparison.referenceByVial[v];
      if (Number.isFinite(ref)) allVals.push(ref);
    }
  }
  if (!allVals.length) {
    return '';
  }
  const minVal = Math.min(0, ...allVals);
  const maxVal = Math.max(...allVals);
  const span = maxVal - minVal;
  if (!Number.isFinite(span)) return '';
  const step = tickStep(span || 1, 4);
  const low = Math.floor(minVal / step) * step;
  const high = Math.ceil(maxVal / step) * step || step;

  const xPos = (idx) => margin.left + ((idx + 0.5) / vials.length) * plotW;
  const yPos = (val) => {
    const clamped = Math.max(low, Math.min(high, val));
    return margin.top + (1 - (clamped - low) / (high - low)) * plotH;
  };

  const parts = [];
  for (const v of buildTicks(low, high, step)) {
    const y = yPos(v).toFixed(1);
    parts.push(`<line class="pk-grid" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(`<text class="pk-tick" x="${margin.left - 6}" y="${(yPos(v) + 3).toFixed(1)}" text-anchor="end">${escapeXml(Number(v.toPrecision(4)))}</text>`);
  }
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${width - margin.right}" y1="${height - margin.bottom}" y2="${height - margin.bottom}"/>`);
  parts.push(`<text class="pk-axis-label" transform="translate(14 ${margin.top + plotH / 2}) rotate(-90)" text-anchor="middle">${escapeXml(`${comparison.metric} (${comparison.units})`)}</text>`);
  parts.push(`<text class="pk-axis-label" x="${margin.left + plotW / 2}" y="${height - 4}" text-anchor="middle">Vial</text>`);

  vials.forEach((vial, idx) => {
    const cx = xPos(idx);
    const pkB = pkBounds[idx];
    if (pkB && Number.isFinite(pkB.y)) {
      const px = cx - 4;
      if (Number.isFinite(pkB.yMin) && Number.isFinite(pkB.yMax) && pkB.yMax > pkB.yMin) {
        parts.push(`<line class="pk-err" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${yPos(pkB.yMax).toFixed(1)}" y2="${yPos(pkB.yMin).toFixed(1)}"/>`);
      }
      parts.push(markerShape(0, px, yPos(pkB.y), 4, 'pk-point', `PhantomKit ${vial}: ${pkB.y.toPrecision(5)}`));
    }
    comparison.vendors.forEach((vnd, vIdx) => {
      const vB = vndBounds[vIdx][idx];
      if (vB && Number.isFinite(vB.y)) {
        const vx = cx + 4 + vIdx * 3;
        if (Number.isFinite(vB.yMin) && Number.isFinite(vB.yMax) && vB.yMax > vB.yMin) {
          parts.push(`<line class="pk-err" x1="${vx.toFixed(1)}" x2="${vx.toFixed(1)}" y1="${yPos(vB.yMax).toFixed(1)}" y2="${yPos(vB.yMin).toFixed(1)}"/>`);
        }
        parts.push(markerShape(vIdx + 1, vx, yPos(vB.y), 4, 'pk-ref-marker', `${vnd.label} ${vial}: ${vB.y.toPrecision(5)}`));
      }
    });
    const ref = showRef ? comparison.referenceByVial[vial] : null;
    if (Number.isFinite(ref)) {
      const yRef = yPos(ref).toFixed(1);
      parts.push(`<line class="pk-err" x1="${(cx - 7).toFixed(1)}" x2="${(cx + 7).toFixed(1)}" y1="${yRef}" y2="${yRef}"><title>${escapeXml(`Reference ${vial}: ${ref.toPrecision(5)}`)}</title></line>`);
    }
    parts.push(`<text class="pk-tick" x="${cx.toFixed(1)}" y="${height - margin.bottom + 14}" text-anchor="middle">${escapeXml(vial)}</text>`);
  });

  return `<svg class="pk-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(`${comparison.metric} vendor comparison`)}">${parts.join('')}</svg>`;
}

/**
 * Render multi-session comparison scatter + live group mean ± SD + calibration reference.
 */
export function renderSessionCompareSvg(comparison) {
  if (!comparison?.vials?.length) {
    return '';
  }
  const vials = comparison.vials;
  const width = Math.max(440, vials.length * 32 + 80);
  const height = 225;
  const margin = { top: 20, right: 18, bottom: 38, left: 56 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const allVals = [];
  for (const s of comparison.sessions) {
    for (const v of vials) {
      if (Number.isFinite(s.vals[v])) allVals.push(s.vals[v]);
    }
  }
  for (const v of vials) {
    if (Number.isFinite(comparison.referenceByVial[v])) allVals.push(comparison.referenceByVial[v]);
    if (Number.isFinite(comparison.groupMean[v])) {
      allVals.push(comparison.groupMean[v] + (comparison.groupStd[v] || 0));
    }
  }
  if (!allVals.length) return '';

  const minVal = Math.min(0, ...allVals);
  const maxVal = Math.max(...allVals);
  const span = maxVal - minVal;
  if (!Number.isFinite(span)) return '';
  const step = tickStep(span || 1, 4);
  const low = Math.floor(minVal / step) * step;
  const high = Math.ceil(maxVal / step) * step || step;

  const xPos = (idx) => margin.left + ((idx + 0.5) / vials.length) * plotW;
  const yPos = (val) => margin.top + (1 - (Math.max(low, Math.min(high, val)) - low) / (high - low)) * plotH;

  const parts = [];
  for (const v of buildTicks(low, high, step)) {
    const y = yPos(v).toFixed(1);
    parts.push(`<line class="pk-grid" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(`<text class="pk-tick" x="${margin.left - 6}" y="${(yPos(v) + 3).toFixed(1)}" text-anchor="end">${escapeXml(Number(v.toPrecision(4)))}</text>`);
  }
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${width - margin.right}" y1="${height - margin.bottom}" y2="${height - margin.bottom}"/>`);
  parts.push(`<text class="pk-axis-label" transform="translate(14 ${margin.top + plotH / 2}) rotate(-90)" text-anchor="middle">${escapeXml(comparison.metric)}</text>`);
  parts.push(`<text class="pk-axis-label" x="${margin.left + plotW / 2}" y="${height - 4}" text-anchor="middle">Vial</text>`);

  vials.forEach((vial, idx) => {
    const cx = xPos(idx);
    const gm = comparison.groupMean[vial];
    const gs = comparison.groupStd[vial];
    if (Number.isFinite(gm)) {
      if (Number.isFinite(gs) && gs > 0) {
        parts.push(`<line class="pk-err" x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${yPos(gm + gs).toFixed(1)}" y2="${yPos(Math.max(low, gm - gs)).toFixed(1)}"/>`);
      }
      parts.push(markerShape(1, cx, yPos(gm), 4.5, 'pk-bar', `Group mean ${vial}: ${gm.toPrecision(5)} ± ${(gs || 0).toPrecision(3)}`));
    }
    comparison.sessions.forEach((sess, sIdx) => {
      const val = sess.vals[vial];
      if (Number.isFinite(val)) {
        const jitter = ((sIdx % 5) - 2) * 2.5;
        parts.push(markerShape(sIdx, cx + jitter, yPos(val), 3.2, 'pk-point', `${sess.label} (${sess.dateStr || 'undated'}) ${vial}: ${val.toPrecision(5)}`));
      }
    });
    const ref = comparison.referenceByVial[vial];
    if (Number.isFinite(ref)) {
      parts.push(`<circle class="pk-ref-marker" cx="${cx.toFixed(1)}" cy="${yPos(ref).toFixed(1)}" r="4.5"><title>${escapeXml(`Reference ${vial}: ${ref.toPrecision(5)}`)}</title></circle>`);
    }
    parts.push(`<text class="pk-tick" x="${cx.toFixed(1)}" y="${height - margin.bottom + 14}" text-anchor="middle">${escapeXml(vial)}</text>`);
  });

  return `<svg class="pk-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(`Multi-session ${comparison.metric} comparison`)}">${parts.join('')}</svg>`;
}

/**
 * Render longitudinal trend over real scan dates using a proportional time axis.
 * Undated sessions are omitted from the time-scaled chart so spacing never misrepresents drift.
 */
export function renderLongitudinalSvg(trend, { selectedVial = 'ALL', visibleVials = null } = {}) {
  const datedSessions = (trend?.sessions || []).filter((s) => s.hasRealDate && Number.isFinite(s.dateMs));
  if (!datedSessions.length || !trend?.vials?.length) {
    return '';
  }
  const visibleSet = visibleVials instanceof Set ? visibleVials : Array.isArray(visibleVials) ? new Set(visibleVials) : null;
  const activeVials =
    selectedVial !== 'ALL'
      ? trend.vials.filter((v) => v === selectedVial)
      : visibleSet
        ? trend.vials.filter((v) => visibleSet.has(v))
        : trend.vials.slice(0, 8);
  if (!activeVials.length) return '';

  const width = 560;
  const height = 230;
  const margin = { top: 20, right: 32, bottom: 42, left: 56 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const allVals = [];
  for (const vial of activeVials) {
    const drift = trend.driftByVial[vial];
    if (!drift) continue;
    for (const pt of drift.points) {
      if (pt.hasRealDate && Number.isFinite(pt.y)) allVals.push(pt.y);
    }
    if (Number.isFinite(drift.reference)) allVals.push(drift.reference);
  }
  if (!allVals.length) return '';

  const minVal = Math.min(...allVals) * 0.92;
  const maxVal = Math.max(...allVals) * 1.08;
  const span = maxVal - minVal;
  if (!Number.isFinite(span)) return '';
  const step = tickStep(span || 1, 4);
  const low = Math.floor(minVal / step) * step;
  const high = Math.ceil(maxVal / step) * step || step;

  const minMs = datedSessions[0].dateMs;
  const maxMs = datedSessions[datedSessions.length - 1].dateMs;
  const msSpan = maxMs - minMs;
  const xPosForMs = (ms) => (msSpan <= 0 ? margin.left + plotW / 2 : margin.left + ((ms - minMs) / msSpan) * plotW);
  const yPos = (val) => margin.top + (1 - (Math.max(low, Math.min(high, val)) - low) / (high - low)) * plotH;

  const parts = [];
  for (const v of buildTicks(low, high, step)) {
    const y = yPos(v).toFixed(1);
    parts.push(`<line class="pk-grid" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(`<text class="pk-tick" x="${margin.left - 6}" y="${(yPos(v) + 3).toFixed(1)}" text-anchor="end">${escapeXml(Number(v.toPrecision(4)))}</text>`);
  }
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${width - margin.right}" y1="${height - margin.bottom}" y2="${height - margin.bottom}"/>`);
  parts.push(`<text class="pk-axis-label" transform="translate(14 ${margin.top + plotH / 2}) rotate(-90)" text-anchor="middle">${escapeXml(trend.metric)}</text>`);

  const seenDateTicks = new Set();
  for (const sess of datedSessions) {
    if (seenDateTicks.has(sess.dateStr)) continue;
    seenDateTicks.add(sess.dateStr);
    const x = xPosForMs(sess.dateMs).toFixed(1);
    parts.push(`<text class="pk-tick" x="${x}" y="${height - margin.bottom + 14}" text-anchor="middle">${escapeXml(sess.dateStr)}</text>`);
  }

  const dashPatterns = ['', '4 2', '2 2', '6 2 2 2'];
  activeVials.forEach((vial, vIdx) => {
    const stableIdx = trend.vials.indexOf(vial);
    const shapeIdx = stableIdx >= 0 ? stableIdx : vIdx;
    const ref = trend.referenceByVial[vial];
    if (Number.isFinite(ref)) {
      const yRef = yPos(ref).toFixed(1);
      parts.push(`<line class="pk-err" x1="${margin.left}" x2="${width - margin.right}" y1="${yRef}" y2="${yRef}" stroke-dasharray="4 3"><title>${escapeXml(`Reference ${vial}: ${ref.toPrecision(5)}`)}</title></line>`);
    }
    const lineCoords = [];
    for (const sess of datedSessions) {
      const val = sess.vals[vial];
      if (Number.isFinite(val)) {
        const cx = xPosForMs(sess.dateMs);
        const cy = yPos(val);
        lineCoords.push(`${cx.toFixed(1)},${cy.toFixed(1)}`);
        parts.push(markerShape(shapeIdx, cx, cy, 3.5, 'pk-point', `${sess.label} (${sess.dateStr}) Vial ${vial}: ${val.toPrecision(5)}`));
      }
    }
    if (lineCoords.length >= 2) {
      const dash = dashPatterns[shapeIdx % dashPatterns.length];
      parts.push(`<polyline class="pk-curve" points="${lineCoords.join(' ')}"${dash ? ` stroke-dasharray="${dash}"` : ''}/>`);
    }
  });

  return `<svg class="pk-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(`Longitudinal ${trend.metric} drift`)}">${parts.join('')}</svg>`;
}
