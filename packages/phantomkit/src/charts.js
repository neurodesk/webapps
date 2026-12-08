/**
 * Pure SVG QA chart builders for PhantomKit reports.
 * Uses only CSS classes styled via --nd-color-* tokens (zero hardcoded colour literals).
 */

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function tickStep(span, count = 4) {
  if (!Number.isFinite(span) || span <= 0) return 1;
  const raw = span / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  return (unit >= Math.sqrt(50) ? 10 : unit >= Math.sqrt(10) ? 5 : unit >= Math.sqrt(2) ? 2 : 1) * power;
}

/**
 * Render a per-vial measured vs. reference comparison SVG chart (with optional ±SD error bars).
 */
export function renderVialComparisonSvg({ rows, referenceByVial = null, yLabel = 'Signal', title = 'Vial measurements' }) {
  const valid = rows.filter((r) => Number.isFinite(r.value));
  if (!valid.length) {
    return '';
  }
  const width = Math.max(420, valid.length * 28 + 80);
  const height = 220;
  const margin = { top: 20, right: 18, bottom: 38, left: 56 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const allVals = [];
  for (const r of valid) {
    const sd = Number.isFinite(r.std) ? r.std : 0;
    allVals.push(r.value + sd, Math.max(0, r.value - sd));
    const ref = referenceByVial?.[r.vial];
    if (Number.isFinite(ref)) allVals.push(ref);
  }
  const minVal = Math.min(0, ...allVals);
  const maxVal = Math.max(...allVals);
  const step = tickStep(maxVal - minVal || 1, 4);
  const low = Math.floor(minVal / step) * step;
  const high = Math.ceil(maxVal / step) * step || step;

  const xPos = (idx) => margin.left + ((idx + 0.5) / valid.length) * plotW;
  const yPos = (val) => margin.top + (1 - (val - low) / (high - low)) * plotH;

  const parts = [];
  for (let v = low; v <= high + step * 0.5; v += step) {
    const y = yPos(v).toFixed(1);
    parts.push(`<line class="pk-grid" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(`<text class="pk-tick" x="${margin.left - 6}" y="${(yPos(v) + 3).toFixed(1)}" text-anchor="end">${Number(v.toPrecision(4))}</text>`);
  }
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${height - margin.bottom}"/>`);
  parts.push(`<line class="pk-axis" x1="${margin.left}" x2="${width - margin.right}" y1="${height - margin.bottom}" y2="${height - margin.bottom}"/>`);
  parts.push(`<text class="pk-axis-label" transform="translate(14 ${margin.top + plotH / 2}) rotate(-90)" text-anchor="middle">${escapeXml(yLabel)}</text>`);
  parts.push(`<text class="pk-axis-label" x="${margin.left + plotW / 2}" y="${height - 4}" text-anchor="middle">Vial</text>`);

  const barW = Math.max(6, Math.min(18, (plotW / valid.length) * 0.52));
  valid.forEach((row, idx) => {
    const cx = xPos(idx);
    const yVal = yPos(row.value);
    const yZero = yPos(Math.max(low, 0));
    const barTop = Math.min(yVal, yZero);
    const barHeight = Math.max(1, Math.abs(yZero - yVal));
    parts.push(
      `<rect class="pk-bar" x="${(cx - barW / 2).toFixed(1)}" y="${barTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${barHeight.toFixed(1)}"><title>${escapeXml(row.vial)}: ${row.value.toPrecision(5)}</title></rect>`,
    );
    if (Number.isFinite(row.std) && row.std > 0) {
      const yHi = yPos(row.value + row.std).toFixed(1);
      const yLo = yPos(Math.max(low, row.value - row.std)).toFixed(1);
      parts.push(`<line class="pk-err" x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${yHi}" y2="${yLo}"/>`);
    }
    const ref = referenceByVial?.[row.vial];
    if (Number.isFinite(ref)) {
      const yRef = yPos(ref).toFixed(1);
      parts.push(
        `<circle class="pk-ref-marker" cx="${cx.toFixed(1)}" cy="${yRef}" r="4"><title>Reference ${escapeXml(row.vial)}: ${ref.toPrecision(5)}</title></circle>`,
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
  const xMax = Math.max(...xs, ...(fit.curve?.xFit || [1])) || 1;
  const yMax = Math.max(...ys, ...(fit.curve?.yFit || [1])) * 1.1 || 1;
  const xPos = (v) => margin.left + (v / xMax) * plotW;
  const yPos = (v) => margin.top + (1 - Math.max(0, v) / yMax) * plotH;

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
    const cx = xPos(xv).toFixed(1);
    const cy = yPos(ys[i]).toFixed(1);
    parts.push(`<circle class="pk-point" cx="${cx}" cy="${cy}" r="3"><title>${escapeXml(xLabel)}=${xv}, S=${ys[i].toPrecision(4)}</title></circle>`);
  });

  const val = metric === 'T1' ? fit.T1_ms : fit.T2_ms;
  const refNote = Number.isFinite(referenceValue) ? ` (ref ${referenceValue.toFixed(1)})` : '';
  const caption = `Vial ${fit.vial}: ${metric}=${val.toFixed(1)} ms${refNote} · R²=${(fit.R2 ?? 0).toFixed(3)}`;
  parts.push(`<text class="pk-title" x="${margin.left}" y="12">${escapeXml(caption)}</text>`);
  parts.push(`<text class="pk-axis-label" x="${margin.left + plotW / 2}" y="${height - 4}" text-anchor="middle">${escapeXml(xLabel)}</text>`);

  return `<svg class="pk-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(caption)}">${parts.join('')}</svg>`;
}
