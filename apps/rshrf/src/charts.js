// Interactive SVG plots and summary tables for rsHRF curves & deconvolved BOLD series.
// Uses only --nd-* CSS tokens and safe DOM textContent (never innerHTML with untrusted data).

import { zscoreSeries } from './rshrf-core.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}, text = null) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) el.setAttribute(k, String(v));
  }
  if (text != null) el.textContent = text;
  return el;
}

function el(tag, className = null, text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function niceExtent(values, fallbackMin = -1, fallbackMax = 1) {
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [fallbackMin, fallbackMax];
  if (lo === hi) return [lo - 1, hi + 1];
  const pad = (hi - lo) * 0.08;
  return [lo - pad, hi + pad];
}

function fmtNum(v, digits = 3) {
  return Number.isFinite(v) ? Number(v).toFixed(digits) : '—';
}

function buildLinePath(xs, ys, xMap, yMap) {
  let d = '';
  for (let i = 0; i < xs.length; i++) {
    const x = xMap(xs[i]);
    const y = yMap(ys[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    d += `${d ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)}`;
  }
  return d;
}

function buildBandPath(xs, mean, sd, xMap, yMap) {
  if (!sd || sd.length !== xs.length) return '';
  const top = [];
  const bot = [];
  for (let i = 0; i < xs.length; i++) {
    const x = xMap(xs[i]);
    top.push(`${x.toFixed(2)},${yMap(mean[i] + sd[i]).toFixed(2)}`);
    bot.push(`${x.toFixed(2)},${yMap(mean[i] - sd[i]).toFixed(2)}`);
  }
  return `M${top.join('L')}L${bot.reverse().join('L')}Z`;
}

// Compute actual half-height interval [tLeft, tRight] on the HRF curve matching parameters.py.
function findHalfHeightSpan(times, curve, height) {
  const len = curve.length;
  if (!(len > 1) || !Number.isFinite(height) || height === 0) return null;
  const halfH = height * 0.5;
  const above = new Int8Array(len);
  for (let i = 0; i < len; i++) {
    above[i] = height > 0 ? (curve[i] >= halfH ? 1 : 0) : (curve[i] <= halfH ? 1 : 0);
  }
  let b = 0;
  let minDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < len - 1; i++) {
    const d = above[i + 1] - above[i];
    if (d < minDiff) {
      minDiff = d;
      b = i;
    }
  }
  let first = -1;
  let last = -1;
  for (let i = 0; i <= b; i++) {
    if (above[i]) {
      if (first === -1) first = i;
      last = i;
    }
  }
  if (first === -1 || last === -1) return null;
  const dt = len > 1 ? times[1] - times[0] : 0;
  // Span the full discrete sample width (last - first + 1) * dt so the drawn bar matches reported FWHM.
  if (first === 0) {
    return [times[0], Math.min(times[len - 1], times[last] + dt)];
  }
  return [
    Math.max(times[0], times[first] - 0.5 * dt),
    Math.min(times[len - 1], times[last] + 0.5 * dt),
  ];
}

// Render interactive HRF curve card (keyboard + pointer inspection, actual half-height span).
function createHrfCard({ title, meta, times, curve, sd = null, height = null, t2p = null, fwhm = null }) {
  const card = el('div', 'rshrf-card');
  const head = el('div', 'rshrf-card-head');
  head.append(el('span', 'rshrf-card-title', title));
  const metaEl = el('span', 'rshrf-card-meta', meta);
  head.append(metaEl);
  card.append(head);

  const W = 680;
  const H = 210;
  const pad = { l: 48, r: 18, t: 14, b: 30 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  const extentSrc = [];
  for (let i = 0; i < curve.length; i++) {
    extentSrc.push(curve[i]);
    if (sd) extentSrc.push(curve[i] + sd[i], curve[i] - sd[i]);
  }
  extentSrc.push(0);
  const [yMin, yMax] = niceExtent(extentSrc);
  const xMin = times[0] ?? 0;
  const xMax = times[times.length - 1] || 24;
  const xMap = (x) => pad.l + ((x - xMin) / Math.max(xMax - xMin, 1e-6)) * plotW;
  const yMap = (y) => pad.t + (1 - (y - yMin) / Math.max(yMax - yMin, 1e-6)) * plotH;

  const svg = svgEl('svg', {
    class: 'rshrf-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    tabindex: '0',
    'aria-label': `${title}. Use Left and Right arrows to inspect samples.`,
  });

  for (let i = 0; i <= 4; i++) {
    const val = yMin + (i / 4) * (yMax - yMin);
    const py = yMap(val);
    svg.append(
      svgEl('line', {
        x1: pad.l,
        x2: W - pad.r,
        y1: py,
        y2: py,
        stroke: 'var(--nd-color-border)',
        'stroke-width': val === 0 ? 1.2 : 0.7,
        'stroke-dasharray': Math.abs(val) < 1e-6 ? null : '2,3',
      }),
    );
    svg.append(
      svgEl(
        'text',
        { x: pad.l - 6, y: py + 3, 'text-anchor': 'end', fill: 'var(--nd-color-text-muted)', 'font-size': 10 },
        fmtNum(val, 2),
      ),
    );
  }

  if (yMin < 0 && yMax > 0) {
    const y0 = yMap(0);
    svg.append(
      svgEl('line', {
        x1: pad.l,
        x2: W - pad.r,
        y1: y0,
        y2: y0,
        stroke: 'var(--nd-color-text-muted)',
        'stroke-width': 1,
        'stroke-opacity': 0.5,
      }),
    );
  }

  const xStep = xMax > 16 ? 4 : 2;
  for (let tx = 0; tx <= xMax + 0.001; tx += xStep) {
    svg.append(
      svgEl(
        'text',
        { x: xMap(tx), y: H - 8, 'text-anchor': 'middle', fill: 'var(--nd-color-text-muted)', 'font-size': 10 },
        `${tx.toFixed(0)}s`,
      ),
    );
  }

  if (sd) {
    svg.append(
      svgEl('path', {
        d: buildBandPath(times, curve, sd, xMap, yMap),
        fill: 'var(--nd-color-primary)',
        'fill-opacity': 0.16,
      }),
    );
  }

  svg.append(
    svgEl('path', {
      d: buildLinePath(times, curve, xMap, yMap),
      fill: 'none',
      stroke: 'var(--nd-color-primary)',
      'stroke-width': 2.2,
    }),
  );

  // Peak & actual half-height crossing annotation (rsHRF T2P is 1-based: (p + 1) * dt).
  if (Number.isFinite(t2p) && Number.isFinite(height) && height !== 0) {
    const dt = times.length > 1 ? times[1] - times[0] : 1;
    const peakIdx = Math.min(curve.length - 1, Math.max(0, Math.round(t2p / dt) - 1));
    const px = xMap(times[peakIdx]);
    const py = yMap(curve[peakIdx]);
    svg.append(
      svgEl('line', {
        x1: px,
        x2: px,
        y1: yMap(0),
        y2: py,
        stroke: 'var(--nd-color-primary)',
        'stroke-width': 1,
        'stroke-dasharray': '3,2',
      }),
    );
    svg.append(svgEl('circle', { cx: px, cy: py, r: 4, fill: 'var(--nd-color-primary)' }));

    if (Number.isFinite(fwhm) && fwhm > 0) {
      const span = findHalfHeightSpan(times, curve, height);
      if (span) {
        const yHalf = yMap(height * 0.5);
        svg.append(
          svgEl('line', {
            x1: xMap(span[0]),
            x2: xMap(span[1]),
            y1: yHalf,
            y2: yHalf,
            stroke: 'var(--nd-color-text)',
            'stroke-width': 1.5,
            'stroke-dasharray': '4,2',
          }),
        );
      }
    }
  }

  const hoverLine = svgEl('line', {
    x1: pad.l,
    x2: pad.l,
    y1: pad.t,
    y2: H - pad.b,
    stroke: 'var(--nd-color-text-muted)',
    'stroke-width': 1,
    visibility: 'hidden',
  });
  const hoverDot = svgEl('circle', {
    cx: pad.l,
    cy: pad.t,
    r: 3.5,
    fill: 'var(--nd-color-text)',
    visibility: 'hidden',
  });
  svg.append(hoverLine, hoverDot);

  let cursorIdx = 0;
  const inspectAt = (idx) => {
    cursorIdx = Math.min(times.length - 1, Math.max(0, idx));
    const px = xMap(times[cursorIdx]);
    const py = yMap(curve[cursorIdx]);
    hoverLine.setAttribute('x1', px);
    hoverLine.setAttribute('x2', px);
    hoverLine.setAttribute('visibility', 'visible');
    hoverDot.setAttribute('cx', px);
    hoverDot.setAttribute('cy', py);
    hoverDot.setAttribute('visibility', 'visible');
    metaEl.textContent = `t = ${fmtNum(times[cursorIdx], 2)} s · HRF = ${fmtNum(curve[cursorIdx], 4)}`;
  };
  const clearInspect = () => {
    hoverLine.setAttribute('visibility', 'hidden');
    hoverDot.setAttribute('visibility', 'hidden');
    metaEl.textContent = meta;
  };

  svg.addEventListener('pointermove', (ev) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((ev.clientX - rect.left) / rect.width) * W;
    const frac = Math.min(1, Math.max(0, (svgX - pad.l) / plotW));
    inspectAt(Math.round(frac * (times.length - 1)));
  });
  svg.addEventListener('pointerleave', clearInspect);
  svg.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      inspectAt(cursorIdx + 1);
    } else if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      inspectAt(cursorIdx - 1);
    } else if (ev.key === 'Escape') {
      clearInspect();
    }
  });
  svg.addEventListener('blur', clearInspect);

  card.append(svg);
  return card;
}

// Render interactive BOLD vs. deconvolved BOLD time-series card (0-based time_s = t * TR).
function createDeconvCard({ title, meta, tr, boldFiltered, boldDeconv, events }) {
  const card = el('div', 'rshrf-card');
  const head = el('div', 'rshrf-card-head');
  head.append(el('span', 'rshrf-card-title', title));
  const metaEl = el('span', 'rshrf-card-meta', meta);
  head.append(metaEl);
  card.append(head);

  const n = boldFiltered.length;
  const zBold = new Float64Array(n);
  const zDeconv = new Float64Array(n);
  zscoreSeries(boldFiltered, zBold);
  zscoreSeries(boldDeconv, zDeconv);
  const times = Float64Array.from({ length: n }, (_, t) => t * tr);

  const W = 680;
  const H = 220;
  const pad = { l: 48, r: 18, t: 14, b: 30 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  const combined = new Float64Array(2 * n);
  combined.set(zBold, 0);
  combined.set(zDeconv, n);
  const [yMin, yMax] = niceExtent(combined, -3, 3);
  const xMin = times[0] ?? 0;
  const xMax = times[n - 1] || n * tr;
  const xMap = (x) => pad.l + ((x - xMin) / Math.max(xMax - xMin, 1e-6)) * plotW;
  const yMap = (y) => pad.t + (1 - (y - yMin) / Math.max(yMax - yMin, 1e-6)) * plotH;

  const svg = svgEl('svg', {
    class: 'rshrf-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    tabindex: '0',
    'aria-label': `${title}. Use Left and Right arrows to inspect timepoints.`,
  });

  for (let i = 0; i <= 4; i++) {
    const val = yMin + (i / 4) * (yMax - yMin);
    const py = yMap(val);
    svg.append(
      svgEl('line', {
        x1: pad.l,
        x2: W - pad.r,
        y1: py,
        y2: py,
        stroke: 'var(--nd-color-border)',
        'stroke-width': 0.7,
        'stroke-dasharray': '2,3',
      }),
    );
    svg.append(
      svgEl(
        'text',
        { x: pad.l - 6, y: py + 3, 'text-anchor': 'end', fill: 'var(--nd-color-text-muted)', 'font-size': 10 },
        fmtNum(val, 1),
      ),
    );
  }

  for (let i = 0; i <= 6; i++) {
    const tx = xMin + (i / 6) * (xMax - xMin);
    svg.append(
      svgEl(
        'text',
        { x: xMap(tx), y: H - 8, 'text-anchor': 'middle', fill: 'var(--nd-color-text-muted)', 'font-size': 10 },
        `${tx.toFixed(0)}s`,
      ),
    );
  }

  const y0 = yMap(0);
  if (events && events.length) {
    for (let i = 0; i < events.length; i++) {
      const idx = events[i];
      if (idx < 0 || idx >= n) continue;
      const px = xMap(times[idx]);
      const py = yMap(zBold[idx]);
      svg.append(
        svgEl('line', {
          x1: px,
          x2: px,
          y1: y0,
          y2: py,
          stroke: 'var(--nd-color-text-muted)',
          'stroke-width': 1,
          'stroke-opacity': 0.45,
        }),
      );
      svg.append(svgEl('circle', { cx: px, cy: py, r: 2.8, fill: 'var(--nd-color-text)' }));
    }
  }

  svg.append(
    svgEl('path', {
      d: buildLinePath(times, zBold, xMap, yMap),
      fill: 'none',
      stroke: 'var(--nd-color-text-muted)',
      'stroke-width': 1.5,
    }),
  );
  svg.append(
    svgEl('path', {
      d: buildLinePath(times, zDeconv, xMap, yMap),
      fill: 'none',
      stroke: 'var(--nd-color-primary)',
      'stroke-width': 1.8,
    }),
  );

  const hoverLine = svgEl('line', {
    x1: pad.l,
    x2: pad.l,
    y1: pad.t,
    y2: H - pad.b,
    stroke: 'var(--nd-color-text-muted)',
    'stroke-width': 1,
    visibility: 'hidden',
  });
  svg.append(hoverLine);

  let cursorIdx = 0;
  const inspectAt = (idx) => {
    cursorIdx = Math.min(n - 1, Math.max(0, idx));
    const px = xMap(times[cursorIdx]);
    hoverLine.setAttribute('x1', px);
    hoverLine.setAttribute('x2', px);
    hoverLine.setAttribute('visibility', 'visible');
    metaEl.textContent = `t = ${fmtNum(times[cursorIdx], 1)} s · BOLD = ${fmtNum(zBold[cursorIdx], 2)} · Deconv = ${fmtNum(zDeconv[cursorIdx], 2)}`;
  };
  const clearInspect = () => {
    hoverLine.setAttribute('visibility', 'hidden');
    metaEl.textContent = meta;
  };

  svg.addEventListener('pointermove', (ev) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((ev.clientX - rect.left) / rect.width) * W;
    const frac = Math.min(1, Math.max(0, (svgX - pad.l) / plotW));
    inspectAt(Math.round(frac * (n - 1)));
  });
  svg.addEventListener('pointerleave', clearInspect);
  svg.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      inspectAt(cursorIdx + 1);
    } else if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      inspectAt(cursorIdx - 1);
    } else if (ev.key === 'Escape') {
      clearInspect();
    }
  });
  svg.addEventListener('blur', clearInspect);

  card.append(svg);
  card.append(
    el(
      'div',
      'rshrf-legend',
      'Accent: deconvolved BOLD (z-score) · Muted: filtered BOLD (z-score) · Dots: detected pseudo-events · T2P uses rsHRF 1-based (p+1)·dt convention',
    ),
  );
  return card;
}

function appendHeaderRow(thead, columns) {
  const tr = document.createElement('tr');
  for (const col of columns) {
    const th = document.createElement('th');
    if (col.numeric) th.className = 'nd-numeric';
    th.textContent = col.label;
    tr.append(th);
  }
  thead.append(tr);
}

function appendDataCells(tr, cells) {
  for (const cell of cells) {
    const td = document.createElement('td');
    if (cell.numeric) td.className = 'nd-numeric';
    td.textContent = cell.text;
    tr.append(td);
  }
}

// Render the full Curves & Metrics report into `container`, preserving focus across updates.
export function renderCurvesReport(container, state, { onSelectIndex }) {
  const focusedId = document.activeElement?.id || null;
  const focusedRowIdx =
    document.activeElement?.dataset?.roiRow != null ? Number(document.activeElement.dataset.roiRow) : null;

  container.replaceChildren();
  if (!state) return;

  const { result, selectedIndex, showMean } = state;
  const hasSelectedVoxel = result.mode === 'nifti' && selectedIndex >= 0 && selectedIndex < result.nActive;
  const effectiveShowMean = result.mode === 'nifti' ? (showMean || !hasSelectedVoxel) : false;

  const controls = el('div', 'nd-report-controls');

  if (result.mode === 'nifti') {
    const field = el('div', 'nd-field');
    const label = el('label', null, 'HRF trace');
    label.setAttribute('for', 'rshrfCurveMode');
    const sel = document.createElement('select');
    sel.id = 'rshrfCurveMode';
    const optVox = document.createElement('option');
    optVox.value = 'voxel';
    if (hasSelectedVoxel) {
      const voxFlat = result.voxelIndices[selectedIndex];
      const [nx, ny] = result.dims;
      const vx = voxFlat % nx;
      const vy = Math.floor(voxFlat / nx) % ny;
      const vz = Math.floor(voxFlat / (nx * ny));
      optVox.textContent = `Selected voxel (${vx}, ${vy}, ${vz})`;
    } else {
      optVox.textContent = 'Crosshair outside active mask';
      optVox.disabled = true;
    }
    const optMean = document.createElement('option');
    optMean.value = 'mean';
    optMean.textContent = `Whole-mask mean (${result.nActive.toLocaleString()} voxels)`;
    sel.append(optVox, optMean);
    sel.value = effectiveShowMean ? 'mean' : 'voxel';
    sel.addEventListener('change', () => onSelectIndex(selectedIndex, sel.value === 'mean'));
    field.append(label, sel);
    controls.append(field);
  } else {
    const field = el('div', 'nd-field');
    const label = el('label', null, 'Region / column');
    label.setAttribute('for', 'rshrfRoiSelect');
    const sel = document.createElement('select');
    sel.id = 'rshrfRoiSelect';
    result.labels.forEach((name, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      opt.textContent = `${name} (T2P ${fmtNum(result.timeToPeak[idx], 2)} s)`;
      sel.append(opt);
    });
    sel.value = String(selectedIndex);
    sel.addEventListener('change', () => onSelectIndex(Number(sel.value), false));
    field.append(label, sel);
    controls.append(field);
  }

  container.append(controls);

  const dt = result.params.dt;
  const times = Float64Array.from({ length: result.hrfLen }, (_, i) => i * dt);
  const charts = el('div', 'rshrf-charts');

  if (result.mode === 'nifti' && effectiveShowMean) {
    charts.append(
      createHrfCard({
        title: `Mean estimated HRF (${result.params.estimation})`,
        meta: `${hasSelectedVoxel ? '' : 'Crosshair outside mask · '}Mean ± SD across ${result.meanHrf.validCount ?? result.nActive} active voxels · dt = ${fmtNum(dt, 2)} s`,
        times,
        curve: result.meanHrf.mean,
        sd: result.meanHrf.sd,
      }),
    );
  } else {
    const hrfSlice = result.hrfCurves.subarray(
      selectedIndex * result.hrfLen,
      (selectedIndex + 1) * result.hrfLen,
    );
    const hVal = result.height[selectedIndex];
    const t2pVal = result.timeToPeak[selectedIndex];
    const fwhmVal = result.fwhm[selectedIndex];
    const evCount = Math.round(result.eventCount[selectedIndex]);
    const labelStr =
      result.mode === 'timeseries'
        ? result.labels[selectedIndex]
        : (() => {
            const flat = result.voxelIndices[selectedIndex];
            const [nx, ny] = result.dims;
            return `Voxel (${flat % nx}, ${Math.floor(flat / nx) % ny}, ${Math.floor(flat / (nx * ny))})`;
          })();

    charts.append(
      createHrfCard({
        title: `Estimated HRF · ${labelStr}`,
        meta:
          evCount === 0
            ? 'No pseudo-events above threshold'
            : `Height ${fmtNum(hVal, 3)} · T2P ${fmtNum(t2pVal, 2)} s · FWHM ${fmtNum(fwhmVal, 2)} s · ${evCount} events`,
        times,
        curve: hrfSlice,
        height: hVal,
        t2p: t2pVal,
        fwhm: fwhmVal,
      }),
    );
  }

  // Show BOLD vs deconvolved time-series when an active voxel or ROI is selected.
  if (result.mode === 'timeseries' || hasSelectedVoxel) {
    const nobs = result.nobs;
    const boldFilt = result.boldFiltered.subarray(selectedIndex * nobs, (selectedIndex + 1) * nobs);
    const boldDec = result.boldDeconv.subarray(selectedIndex * nobs, (selectedIndex + 1) * nobs);
    const events = result.eventsByVoxel[selectedIndex];
    const seriesLabel =
      result.mode === 'timeseries'
        ? result.labels[selectedIndex]
        : (() => {
            const flat = result.voxelIndices[selectedIndex];
            const [nx, ny] = result.dims;
            return `Voxel (${flat % nx}, ${Math.floor(flat / nx) % ny}, ${Math.floor(flat / (nx * ny))})`;
          })();

    charts.append(
      createDeconvCard({
        title: `BOLD vs. deconvolved signal · ${seriesLabel}`,
        meta: `${nobs} volumes · TR = ${fmtNum(result.params.TR, 2)} s · ${events?.length ?? 0} pseudo-events · ${result.params.wiener ? 'Iterative Wiener' : 'Fourier Wiener'}`,
        tr: result.params.TR,
        boldFiltered: boldFilt,
        boldDeconv: boldDec,
        events,
      }),
    );
  }

  container.append(charts);

  const scroll = el('div', 'nd-table-scroll');
  const table = el('table', 'nd-data-table nd-wrap-words');

  if (result.mode === 'nifti') {
    table.append(
      el(
        'caption',
        null,
        `Summary across ${result.nActive.toLocaleString()} active voxels (${result.params.estimation}, TR ${fmtNum(result.params.TR, 2)} s)`,
      ),
    );
    const thead = document.createElement('thead');
    appendHeaderRow(thead, [
      { label: 'Metric', numeric: false },
      { label: 'Mean', numeric: true },
      { label: 'Median', numeric: true },
      { label: 'SD', numeric: true },
      { label: 'Min', numeric: true },
      { label: 'Max', numeric: true },
    ]);
    const tbody = document.createElement('tbody');
    const labelsMap = [
      ['height', 'Response height'],
      ['time_to_peak_s', 'Time-to-peak (s)'],
      ['fwhm_s', 'FWHM (s)'],
      ['event_count', 'Pseudo-events'],
    ];
    for (const [key, label] of labelsMap) {
      const s = result.summary[key];
      const trEl = document.createElement('tr');
      appendDataCells(trEl, [
        { text: label, numeric: false },
        { text: fmtNum(s.mean, 3), numeric: true },
        { text: fmtNum(s.median, 3), numeric: true },
        { text: fmtNum(s.sd, 3), numeric: true },
        { text: fmtNum(s.min, 3), numeric: true },
        { text: fmtNum(s.max, 3), numeric: true },
      ]);
      tbody.append(trEl);
    }
    table.append(thead, tbody);
  } else {
    table.append(
      el(
        'caption',
        null,
        `ROI HRF shape parameters (${result.nActive}/${result.nCols} active columns · click a row to inspect)`,
      ),
    );
    const thead = document.createElement('thead');
    appendHeaderRow(thead, [
      { label: 'Region', numeric: false },
      { label: 'Height', numeric: true },
      { label: 'T2P (s)', numeric: true },
      { label: 'FWHM (s)', numeric: true },
      { label: 'Events', numeric: true },
      { label: 'Onset lag (s)', numeric: true },
    ]);
    const tbody = document.createElement('tbody');
    result.rows.forEach((row, idx) => {
      const trEl = document.createElement('tr');
      if (idx === selectedIndex) trEl.dataset.flag = 'selected';
      trEl.dataset.roiRow = String(idx);
      trEl.tabIndex = 0;
      trEl.setAttribute('role', 'button');
      appendDataCells(trEl, [
        { text: row.label, numeric: false },
        { text: fmtNum(row.height, 4), numeric: true },
        { text: fmtNum(row.timeToPeak, 2), numeric: true },
        { text: fmtNum(row.fwhm, 2), numeric: true },
        { text: String(Math.round(row.eventCount)), numeric: true },
        { text: fmtNum(row.onsetLagSec, 2), numeric: true },
      ]);
      const pick = () => onSelectIndex(idx, false);
      trEl.addEventListener('click', pick);
      trEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          pick();
        }
      });
      tbody.append(trEl);
    });
    table.append(thead, tbody);
  }

  scroll.append(table);
  container.append(scroll);

  // Restore keyboard focus cleanly after re-rendering.
  if (focusedId) {
    const nextFocus = container.querySelector(`#${focusedId}`);
    if (nextFocus) nextFocus.focus();
  } else if (focusedRowIdx != null) {
    const nextRow = container.querySelector(`tr[data-roi-row="${focusedRowIdx}"]`);
    if (nextRow) nextRow.focus();
  }
}
