/**
 * Interactive SVG normative centile trajectory and Z-score distribution plots.
 * Styled exclusively via --nd-* design-system tokens (no hardcoded colour literals).
 */

import { normPdf, normPpf } from './engine/stats.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = text;
  return node;
}

function niceTicks(min, max, count = 5) {
  if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) {
    return [min || 0];
  }
  const span = max - min;
  const rawStep = span / Math.max(1, count - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  const step = norm <= 1.5 ? mag : norm <= 3 ? 2 * mag : norm <= 7 ? 5 * mag : 10 * mag;
  const start = Math.ceil(min / step) * step;
  const ticks = [];
  for (let v = start; v <= max + step * 1e-6; v += step) {
    ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  }
  return ticks.length ? ticks : [min, max];
}

function fmtTick(v) {
  const av = Math.abs(v);
  if (av === 0) return '0';
  if (av >= 1e5 || av < 1e-2) return v.toExponential(1);
  if (av >= 100) return v.toFixed(0);
  if (av >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

/**
 * Render interactive normative centile trajectory plot.
 */
export function renderCentileTrajectoryPlot(container, {
  curve,
  subjects,
  covariateName,
  responseName,
  batchLabel,
  isWarped,
}) {
  container.replaceChildren();
  const W = 760;
  const H = 400;
  const pad = { top: 28, right: 56, bottom: 48, left: 68 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;

  for (const xv of curve.x) {
    if (xv < xMin) xMin = xv;
    if (xv > xMax) xMax = xv;
  }
  for (const cArr of curve.curves) {
    for (const yv of cArr) {
      if (yv < yMin) yMin = yv;
      if (yv > yMax) yMax = yv;
    }
  }
  for (const s of subjects) {
    if (s.x < xMin) xMin = s.x;
    if (s.x > xMax) xMax = s.x;
    if (s.y < yMin) yMin = s.y;
    if (s.y > yMax) yMax = s.y;
  }

  const xPad = (xMax - xMin || 1) * 0.04;
  const yPad = (yMax - yMin || 1) * 0.08;
  xMin -= xPad;
  xMax += xPad;
  yMin -= yPad;
  yMax += yPad;

  const sx = (v) => pad.left + ((v - xMin) / (xMax - xMin)) * plotW;
  const sy = (v) => pad.top + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

  const svg = el('svg', {
    viewBox: `0 0 ${W} ${H}`,
    class: 'pcn-chart-svg',
    role: 'img',
    'aria-label': `Normative centile trajectories for ${responseName} vs ${covariateName}`,
  });

  // Gridlines & axes
  const xTicks = niceTicks(xMin, xMax, 6);
  const yTicks = niceTicks(yMin, yMax, 6);

  for (const xt of xTicks) {
    const px = sx(xt);
    svg.append(el('line', {
      x1: px, y1: pad.top, x2: px, y2: pad.top + plotH,
      stroke: 'var(--nd-color-border)', 'stroke-dasharray': '2,3', 'stroke-width': 1,
    }));
    svg.append(el('text', {
      x: px, y: pad.top + plotH + 18,
      'text-anchor': 'middle', fill: 'var(--nd-color-muted)', 'font-size': 11,
    }, fmtTick(xt)));
  }
  for (const yt of yTicks) {
    const py = sy(yt);
    svg.append(el('line', {
      x1: pad.left, y1: py, x2: pad.left + plotW, y2: py,
      stroke: 'var(--nd-color-border)', 'stroke-dasharray': '2,3', 'stroke-width': 1,
    }));
    svg.append(el('text', {
      x: pad.left - 8, y: py + 4,
      'text-anchor': 'end', fill: 'var(--nd-color-muted)', 'font-size': 11,
    }, fmtTick(yt)));
  }

  // Axis frame
  svg.append(el('rect', {
    x: pad.left, y: pad.top, width: plotW, height: plotH,
    fill: 'none', stroke: 'var(--nd-color-border)', 'stroke-width': 1,
  }));

  // Shaded 5th-95th and 25th-75th bands
  const makeBandPath = (lo, hi) => {
    const pts = [];
    for (let i = 0; i < curve.x.length; i++) {
      pts.push(`${i === 0 ? 'M' : 'L'}${sx(curve.x[i]).toFixed(1)},${sy(hi[i]).toFixed(1)}`);
    }
    for (let i = curve.x.length - 1; i >= 0; i--) {
      pts.push(`L${sx(curve.x[i]).toFixed(1)},${sy(lo[i]).toFixed(1)}`);
    }
    pts.push('Z');
    return pts.join(' ');
  };

  if (curve.curves.length >= 5) {
    svg.append(el('path', {
      d: makeBandPath(curve.curves[0], curve.curves[4]),
      fill: 'var(--nd-color-primary)', 'fill-opacity': 0.08,
    }));
    svg.append(el('path', {
      d: makeBandPath(curve.curves[1], curve.curves[3]),
      fill: 'var(--nd-color-primary)', 'fill-opacity': 0.14,
    }));
  }

  // Centile curves
  const labels = ['5%', '25%', '50%', '75%', '95%'];
  curve.curves.forEach((cArr, idx) => {
    const isMedian = idx === 2;
    const isOuter = idx === 0 || idx === 4;
    const d = curve.x.map((xv, i) => `${i === 0 ? 'M' : 'L'}${sx(xv).toFixed(1)},${sy(cArr[i]).toFixed(1)}`).join(' ');
    svg.append(el('path', {
      d,
      fill: 'none',
      stroke: 'var(--nd-color-primary)',
      'stroke-width': isMedian ? 2.2 : 1.2,
      'stroke-dasharray': isOuter ? '4,3' : isMedian ? '' : '2,2',
      'stroke-opacity': isMedian ? 1 : 0.75,
    }));
    const lastY = sy(cArr[cArr.length - 1]);
    const lastX = sx(curve.x[curve.x.length - 1]);
    svg.append(el('text', {
      x: lastX + 6,
      y: lastY + 4,
      fill: 'var(--nd-color-muted)',
      'font-size': 10,
    }, labels[idx] ?? ''));
  });

  // Tooltip element
  const tooltip = document.createElement('div');
  tooltip.className = 'pcn-tooltip';
  tooltip.hidden = true;

  // Test subjects
  for (const s of subjects) {
    const cx = sx(s.x);
    const cy = sy(s.y);
    const absZ = Math.abs(s.z);
    const isSevere = absZ > 2.58;
    const isExtreme = absZ > 1.96;
    const fill = isSevere
      ? 'var(--nd-color-error)'
      : isExtreme
        ? 'var(--nd-color-warning)'
        : 'var(--nd-color-text)';
    const opacity = isExtreme ? 0.92 : 0.55;
    const r = isSevere ? 4.4 : isExtreme ? 3.8 : 2.8;

    let marker;
    if (s.extrapolated) {
      marker = el('polygon', {
        points: `${cx},${cy - 5} ${cx + 5},${cy} ${cx},${cy + 5} ${cx - 5},${cy}`,
        fill: 'none',
        stroke: fill,
        'stroke-width': 1.6,
        class: 'pcn-point',
      });
    } else {
      marker = el('circle', {
        cx,
        cy,
        r,
        fill,
        'fill-opacity': opacity,
        stroke: isExtreme ? 'var(--nd-color-surface)' : 'none',
        'stroke-width': isExtreme ? 0.8 : 0,
        class: 'pcn-point',
      });
    }

    const tipText = `${s.id} · ${covariateName}=${fmtTick(s.x)} · Y=${fmtTick(s.y)} · ${isWarped ? 'Mean(trunc)' : 'Pred'}=${fmtTick(s.yhat)} · Z=${s.z.toFixed(2)}${s.extrapolated ? ' (extrapolated)' : ''}`;
    marker.append(el('title', {}, tipText));
    marker.addEventListener('mouseenter', (ev) => {
      tooltip.textContent = tipText;
      tooltip.hidden = false;
      const rect = container.getBoundingClientRect();
      tooltip.style.left = `${Math.min(rect.width - 220, Math.max(8, ev.clientX - rect.left + 12))}px`;
      tooltip.style.top = `${Math.max(8, ev.clientY - rect.top - 28)}px`;
    });
    marker.addEventListener('mouseleave', () => {
      tooltip.hidden = true;
    });
    svg.append(marker);
  }

  // Axis titles
  svg.append(el('text', {
    x: pad.left + plotW / 2,
    y: H - 10,
    'text-anchor': 'middle',
    fill: 'var(--nd-color-text)',
    'font-size': 12,
  }, covariateName));

  svg.append(el('text', {
    x: 16,
    y: pad.top + plotH / 2,
    'text-anchor': 'middle',
    fill: 'var(--nd-color-text)',
    'font-size': 12,
    transform: `rotate(-90 16 ${pad.top + plotH / 2})`,
  }, responseName));

  svg.append(el('text', {
    x: pad.left,
    y: 16,
    fill: 'var(--nd-color-muted)',
    'font-size': 11,
  }, `${responseName} · ${batchLabel} · n=${subjects.length}`));

  container.append(svg, tooltip);
}

/**
 * Render Z-score histogram (with N(0,1) reference) and Normal Q-Q plot side by side.
 */
export function renderZDistributionPlot(container, { z, responseName, metrics }) {
  container.replaceChildren();
  const finite = z.filter(Number.isFinite);
  if (!finite.length) return;

  const W = 760;
  const H = 340;
  const svg = el('svg', {
    viewBox: `0 0 ${W} ${H}`,
    class: 'pcn-chart-svg',
    role: 'img',
    'aria-label': `Z-score histogram and normal Q-Q plot for ${responseName}`,
  });

  // Left panel: Histogram + N(0,1) density
  const lp = { left: 52, top: 30, width: 310, height: 255 };
  const zMin = Math.min(-3.5, Math.min(...finite));
  const zMax = Math.max(3.5, Math.max(...finite));
  const nBins = Math.min(28, Math.max(10, Math.round(Math.sqrt(finite.length) * 1.4)));
  const binW = (zMax - zMin) / nBins;
  const counts = new Array(nBins).fill(0);
  for (const v of finite) {
    const b = Math.min(nBins - 1, Math.max(0, Math.floor((v - zMin) / binW)));
    counts[b] += 1;
  }
  const densities = counts.map((c) => c / (finite.length * binW));
  const maxD = Math.max(0.45, ...densities) * 1.1;

  const hx = (v) => lp.left + ((v - zMin) / (zMax - zMin)) * lp.width;
  const hy = (d) => lp.top + lp.height - (d / maxD) * lp.height;

  svg.append(el('rect', {
    x: lp.left, y: lp.top, width: lp.width, height: lp.height,
    fill: 'none', stroke: 'var(--nd-color-border)', 'stroke-width': 1,
  }));

  for (let i = 0; i < nBins; i++) {
    const x0 = hx(zMin + i * binW);
    const x1 = hx(zMin + (i + 1) * binW);
    const yTop = hy(densities[i]);
    svg.append(el('rect', {
      x: x0 + 0.5,
      y: yTop,
      width: Math.max(1, x1 - x0 - 1),
      height: lp.top + lp.height - yTop,
      fill: 'var(--nd-color-primary)',
      'fill-opacity': 0.35,
      stroke: 'var(--nd-color-primary)',
      'stroke-width': 0.8,
    }));
  }

  // N(0,1) curve
  const curvePts = [];
  for (let i = 0; i <= 80; i++) {
    const zv = zMin + ((zMax - zMin) * i) / 80;
    curvePts.push(`${i === 0 ? 'M' : 'L'}${hx(zv).toFixed(1)},${hy(normPdf(zv)).toFixed(1)}`);
  }
  svg.append(el('path', {
    d: curvePts.join(' '),
    fill: 'none',
    stroke: 'var(--nd-color-text)',
    'stroke-width': 1.8,
  }));

  // ±1.96 reference lines
  for (const bound of [-1.96, 1.96]) {
    if (bound >= zMin && bound <= zMax) {
      const bx = hx(bound);
      svg.append(el('line', {
        x1: bx, y1: lp.top, x2: bx, y2: lp.top + lp.height,
        stroke: 'var(--nd-color-warning)', 'stroke-dasharray': '4,3', 'stroke-width': 1.2,
      }));
    }
  }

  for (const xt of niceTicks(zMin, zMax, 6)) {
    svg.append(el('text', {
      x: hx(xt), y: lp.top + lp.height + 16,
      'text-anchor': 'middle', fill: 'var(--nd-color-muted)', 'font-size': 10,
    }, fmtTick(xt)));
  }
  svg.append(el('text', {
    x: lp.left + lp.width / 2, y: 18,
    'text-anchor': 'middle', fill: 'var(--nd-color-text)', 'font-size': 12,
  }, 'Z-score density vs N(0, 1)'));
  svg.append(el('text', {
    x: lp.left + lp.width / 2, y: H - 14,
    'text-anchor': 'middle', fill: 'var(--nd-color-muted)', 'font-size': 11,
  }, `Skew=${metrics.Skewness.toFixed(2)} · Kurt=${metrics.Kurtosis.toFixed(2)} · |Z|>1.96: ${metrics.outlier196Pct.toFixed(1)}%`));

  // Right panel: Normal Q-Q plot
  const rp = { left: 425, top: 30, width: 310, height: 255 };
  const sorted = finite.slice().sort((a, b) => a - b);
  const n = sorted.length;
  const theo = sorted.map((_, i) => normPpf((i + 0.5) / n));
  const qMin = Math.min(theo[0], sorted[0], -3);
  const qMax = Math.max(theo[n - 1], sorted[n - 1], 3);
  const qx = (v) => rp.left + ((v - qMin) / (qMax - qMin)) * rp.width;
  const qy = (v) => rp.top + rp.height - ((v - qMin) / (qMax - qMin)) * rp.height;

  svg.append(el('rect', {
    x: rp.left, y: rp.top, width: rp.width, height: rp.height,
    fill: 'none', stroke: 'var(--nd-color-border)', 'stroke-width': 1,
  }));
  svg.append(el('line', {
    x1: qx(qMin), y1: qy(qMin), x2: qx(qMax), y2: qy(qMax),
    stroke: 'var(--nd-color-muted)', 'stroke-dasharray': '4,3', 'stroke-width': 1.2,
  }));

  for (let i = 0; i < n; i++) {
    svg.append(el('circle', {
      cx: qx(theo[i]),
      cy: qy(sorted[i]),
      r: 2.5,
      fill: Math.abs(sorted[i]) > 1.96 ? 'var(--nd-color-warning)' : 'var(--nd-color-primary)',
      'fill-opacity': 0.75,
    }));
  }

  for (const qt of niceTicks(qMin, qMax, 5)) {
    svg.append(el('text', {
      x: qx(qt), y: rp.top + rp.height + 16,
      'text-anchor': 'middle', fill: 'var(--nd-color-muted)', 'font-size': 10,
    }, fmtTick(qt)));
    svg.append(el('text', {
      x: rp.left - 6, y: qy(qt) + 3,
      'text-anchor': 'end', fill: 'var(--nd-color-muted)', 'font-size': 10,
    }, fmtTick(qt)));
  }
  svg.append(el('text', {
    x: rp.left + rp.width / 2, y: 18,
    'text-anchor': 'middle', fill: 'var(--nd-color-text)', 'font-size': 12,
  }, 'Normal Q-Q plot'));
  svg.append(el('text', {
    x: rp.left + rp.width / 2, y: H - 14,
    'text-anchor': 'middle', fill: 'var(--nd-color-muted)', 'font-size': 11,
  }, `Shapiro-Wilk W=${metrics.ShapiroW.toFixed(4)} (expected ~5% |Z|>1.96)`));

  container.append(svg);
}
