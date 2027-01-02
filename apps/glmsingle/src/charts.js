// Interactive SVG diagnostic plots and summary tables for GLMsingle.
// Uses only --nd-* CSS tokens and safe DOM textContent (never innerHTML).

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) node.setAttribute(k, String(v));
  }
  if (text != null) node.textContent = text;
  return node;
}

function el(tag, className = null, text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function fmt(v, digits = 2) {
  return Number.isFinite(v) ? Number(v).toFixed(digits) : '—';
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
  const pad = (hi - lo) * 0.1;
  return [lo - pad, hi + pad];
}

function linePath(xs, ys, xMap, yMap) {
  let d = '';
  for (let i = 0; i < xs.length; i++) {
    const x = xMap(xs[i]);
    const y = yMap(ys[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    d += `${d ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)}`;
  }
  return d;
}

function makeAxesSvg(W, H, pad, { xTicks, yTicks, xMap, yMap, xLabel, yLabel, ariaLabel }) {
  const svg = svgEl('svg', {
    class: 'glmsingle-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': ariaLabel,
  });

  for (const val of yTicks) {
    const py = yMap(val);
    svg.append(
      svgEl('line', {
        x1: pad.l,
        x2: W - pad.r,
        y1: py,
        y2: py,
        stroke: 'var(--nd-color-border)',
        'stroke-width': Math.abs(val) < 1e-9 ? 1.1 : 0.7,
        'stroke-dasharray': Math.abs(val) < 1e-9 ? null : '2,3',
      }),
    );
    svg.append(
      svgEl(
        'text',
        { x: pad.l - 6, y: py + 3, 'text-anchor': 'end', fill: 'var(--nd-color-text-muted)', 'font-size': 10 },
        fmt(val, Math.abs(val) >= 100 ? 0 : Math.abs(val) >= 10 ? 1 : 2),
      ),
    );
  }

  for (const { value, label } of xTicks) {
    const px = xMap(value);
    svg.append(
      svgEl(
        'text',
        { x: px, y: H - 14, 'text-anchor': 'middle', fill: 'var(--nd-color-text-muted)', 'font-size': 10 },
        label,
      ),
    );
  }

  if (xLabel) {
    svg.append(
      svgEl(
        'text',
        {
          x: pad.l + (W - pad.l - pad.r) / 2,
          y: H - 2,
          'text-anchor': 'middle',
          fill: 'var(--nd-color-text-muted)',
          'font-size': 10,
        },
        xLabel,
      ),
    );
  }

  if (yLabel) {
    svg.append(
      svgEl(
        'text',
        {
          x: 12,
          y: pad.t + (H - pad.t - pad.b) / 2,
          'text-anchor': 'middle',
          fill: 'var(--nd-color-text-muted)',
          'font-size': 10,
          transform: `rotate(-90 12 ${pad.t + (H - pad.t - pad.b) / 2})`,
        },
        yLabel,
      ),
    );
  }

  return svg;
}

function renderXvalCard(diagnostics) {
  const trend = diagnostics.xvaltrend;
  if (!Array.isArray(trend) || trend.length < 2) return null;

  const card = el('div', 'glmsingle-card');
  const head = el('div', 'glmsingle-card-head');
  head.append(el('span', 'glmsingle-card-title', 'GLMdenoise cross-validation curve'));
  const relGain = trend[diagnostics.pcnum] - trend[0];
  head.append(
    el(
      'span',
      'glmsingle-card-meta',
      `Selected: ${diagnostics.pcnum} PCs (Δ = ${relGain >= 0 ? '+' : ''}${fmt(relGain, 2)} · noise pool: ${diagnostics.noisePoolCount.toLocaleString()} vox)`,
    ),
  );
  card.append(head);

  const W = 680;
  const H = 200;
  const pad = { l: 58, r: 18, t: 14, b: 32 };
  const [yMin, yMax] = niceExtent(trend);
  const xs = trend.map((_, i) => i);
  const xMap = (x) => pad.l + (x / Math.max(1, xs.length - 1)) * (W - pad.l - pad.r);
  const yMap = (y) => pad.t + (1 - (y - yMin) / Math.max(yMax - yMin, 1e-6)) * (H - pad.t - pad.b);
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + t * (yMax - yMin));
  const xTicks = xs.map((i) => ({ value: i, label: String(i) }));

  const svg = makeAxesSvg(W, H, pad, {
    xTicks,
    yTicks,
    xMap,
    yMap,
    xLabel: 'Number of GLMdenoise PCs',
    yLabel: 'CV score',
    ariaLabel: `GLMdenoise cross-validation performance across 0 to ${xs.length - 1} PCs, selecting ${diagnostics.pcnum} PCs.`,
  });

  const selX = xMap(diagnostics.pcnum);
  const selY = yMap(trend[diagnostics.pcnum]);
  svg.append(
    svgEl('line', {
      x1: selX,
      x2: selX,
      y1: pad.t,
      y2: H - pad.b,
      stroke: 'var(--nd-color-primary)',
      'stroke-width': 1.2,
      'stroke-dasharray': '3,3',
    }),
  );
  svg.append(
    svgEl('path', {
      d: linePath(xs, trend, xMap, yMap),
      fill: 'none',
      stroke: 'var(--nd-color-text)',
      'stroke-width': 1.8,
    }),
  );
  for (let i = 0; i < xs.length; i++) {
    const isSel = i === diagnostics.pcnum;
    svg.append(
      svgEl('circle', {
        cx: xMap(i),
        cy: yMap(trend[i]),
        r: isSel ? 5 : 3,
        fill: isSel ? 'var(--nd-color-primary)' : 'var(--nd-color-text-muted)',
      }),
    );
  }
  card.append(svg);
  return card;
}

function renderHrfCard(result, selectedIdx) {
  const lib = result.hrfLibrary;
  const assumed = result.hrfToAssume;
  const tr = result.diagnostics.tr;
  const chosenH = selectedIdx >= 0 ? result.inspectArrays.hrfIndex[selectedIdx] : 0;

  const card = el('div', 'glmsingle-card');
  const head = el('div', 'glmsingle-card-head');
  head.append(el('span', 'glmsingle-card-title', `HRF library (${lib.length} basis functions) & selected HRF`));
  head.append(
    el(
      'span',
      'glmsingle-card-meta',
      `Selected HRF #${chosenH + 1} · TR = ${tr} s · stimdur = ${result.diagnostics.stimdur} s`,
    ),
  );
  card.append(head);

  const W = 680;
  const H = 200;
  const pad = { l: 48, r: 18, t: 14, b: 32 };
  const nPts = lib[0].length;
  const times = Array.from({ length: nPts }, (_, i) => i * tr);
  const allVals = [0, 1];
  for (const curve of lib) {
    for (const v of curve) allVals.push(v);
  }
  const [yMin, yMax] = niceExtent(allVals, -0.3, 1.1);
  const xMax = times[times.length - 1] || 30;
  const xMap = (x) => pad.l + (x / Math.max(xMax, 1e-6)) * (W - pad.l - pad.r);
  const yMap = (y) => pad.t + (1 - (y - yMin) / Math.max(yMax - yMin, 1e-6)) * (H - pad.t - pad.b);
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + t * (yMax - yMin));
  const step = xMax > 30 ? 10 : 5;
  const xTicks = [];
  for (let t = 0; t <= xMax + 0.001; t += step) xTicks.push({ value: t, label: `${t}s` });

  const svg = makeAxesSvg(W, H, pad, {
    xTicks,
    yTicks,
    xMap,
    yMap,
    xLabel: 'Time from trial onset (s)',
    yLabel: 'HRF (norm.)',
    ariaLabel: `GLMsingle ${lib.length}-HRF library with selected HRF #${chosenH + 1} highlighted.`,
  });

  // Draw all library curves faintly
  for (let h = 0; h < lib.length; h++) {
    if (h === chosenH) continue;
    svg.append(
      svgEl('path', {
        d: linePath(times, lib[h], xMap, yMap),
        fill: 'none',
        stroke: 'var(--nd-color-text-muted)',
        'stroke-opacity': 0.28,
        'stroke-width': 1,
      }),
    );
  }

  // Assumed canonical HRF dashed
  const assumedTimes = Array.from({ length: assumed.length }, (_, i) => i * tr);
  svg.append(
    svgEl('path', {
      d: linePath(assumedTimes, assumed, xMap, yMap),
      fill: 'none',
      stroke: 'var(--nd-color-text)',
      'stroke-width': 1.4,
      'stroke-dasharray': '4,3',
    }),
  );

  // Selected HRF highlighted in primary green
  if (lib[chosenH]) {
    svg.append(
      svgEl('path', {
        d: linePath(times, lib[chosenH], xMap, yMap),
        fill: 'none',
        stroke: 'var(--nd-color-primary)',
        'stroke-width': 2.4,
      }),
    );
  }

  // Overlay normalized empirical FIR grand average if available
  if (result.fir?.firGrandAvg?.length > 1) {
    const firVals = result.fir.firGrandAvg;
    const firPeak = Math.max(...firVals.map(Math.abs));
    if (firPeak > 0) {
      const firNorm = firVals.map((v) => v / firPeak);
      svg.append(
        svgEl('path', {
          d: linePath(result.fir.times, firNorm, xMap, yMap),
          fill: 'none',
          stroke: 'var(--nd-color-warning)',
          'stroke-width': 1.6,
        }),
      );
    }
  }

  card.append(svg);
  card.append(
    el(
      'p',
      'glmsingle-legend',
      'Solid green: selected voxel/ROI HRF · Dashed: assumed canonical HRF · Faint: 20-HRF library · Amber: peak-normalized run-wise FIR.',
    ),
  );
  return card;
}

function renderTrialBetasCard(result, selectedIdx) {
  if (selectedIdx < 0) return null;
  const d = result.diagnostics;
  const nTrials = d.totalTrials;
  const off = selectedIdx * nTrials;
  const betas = Array.from(result.inspectArrays.finalBetas.subarray(off, off + nTrials));
  const r2 = result.inspectArrays.finalR2[selectedIdx];
  const hrfIdx = result.inspectArrays.hrfIndex[selectedIdx];
  const frac = result.inspectArrays.fracValue ? result.inspectArrays.fracValue[selectedIdx] : 1;

  let targetLabel;
  if (result.mode === 'roi') {
    targetLabel = result.labels[selectedIdx] ?? `ROI ${selectedIdx + 1}`;
  } else {
    const [nx, ny] = result.dims;
    const vx = selectedIdx % nx;
    const rem = Math.floor(selectedIdx / nx);
    const vy = rem % ny;
    const vz = Math.floor(rem / ny);
    targetLabel = `Voxel (${vx}, ${vy}, ${vz})`;
  }

  const card = el('div', 'glmsingle-card');
  const head = el('div', 'glmsingle-card-head');
  head.append(el('span', 'glmsingle-card-title', `Single-trial betas — ${targetLabel}`));
  head.append(
    el(
      'span',
      'glmsingle-card-meta',
      `R² = ${fmt(r2, 1)}% · HRF #${hrfIdx + 1} · FRAC = ${fmt(frac, 2)} · ${nTrials} trials`,
    ),
  );
  card.append(head);

  const W = 680;
  const H = 190;
  const pad = { l: 50, r: 16, t: 12, b: 30 };
  const [yMin, yMax] = niceExtent([...betas, 0], -1, 1);
  const plotW = W - pad.l - pad.r;
  const xMap = (i) => pad.l + ((i + 0.5) / Math.max(1, nTrials)) * plotW;
  const yMap = (y) => pad.t + (1 - (y - yMin) / Math.max(yMax - yMin, 1e-6)) * (H - pad.t - pad.b);
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + t * (yMax - yMin));
  const tickStep = Math.max(1, Math.ceil(nTrials / 12));
  const xTicks = [];
  for (let i = 0; i < nTrials; i += tickStep) xTicks.push({ value: i, label: String(i + 1) });

  const unitLabel = result.diagnostics.wantpercentbold === false ? 'Beta (raw signal)' : '% BOLD';
  const svg = makeAxesSvg(W, H, pad, {
    xTicks,
    yTicks,
    xMap,
    yMap,
    xLabel: 'Trial index (chronological across runs)',
    yLabel: unitLabel,
    ariaLabel: `Single-trial beta weights (${unitLabel}) for ${targetLabel} across ${nTrials} trials.`,
  });

  const y0 = yMap(0);
  const barW = Math.max(2, (plotW / Math.max(1, nTrials)) * 0.72);
  for (let k = 0; k < nTrials; k++) {
    const val = betas[k];
    if (!Number.isFinite(val)) continue;
    const cx = xMap(k);
    const py = yMap(val);
    const yTop = Math.min(y0, py);
    const h = Math.max(1, Math.abs(py - y0));
    svg.append(
      svgEl('rect', {
        x: (cx - barW / 2).toFixed(2),
        y: yTop.toFixed(2),
        width: barW.toFixed(2),
        height: h.toFixed(2),
        rx: 1,
        fill: val >= 0 ? 'var(--nd-color-primary)' : 'var(--nd-color-text-muted)',
        'fill-opacity': val >= 0 ? 0.85 : 0.65,
      }),
    );
  }
  card.append(svg);
  return card;
}

function renderHrfHistogramCard(result) {
  const hist = result.hrfHistogram;
  if (!Array.isArray(hist) || hist.length <= 1) return null;

  const card = el('div', 'glmsingle-card');
  const head = el('div', 'glmsingle-card-head');
  head.append(el('span', 'glmsingle-card-title', 'Optimal HRF distribution across voxels'));
  const maxCount = Math.max(1, ...hist);
  const modeIdx = hist.indexOf(maxCount);
  head.append(el('span', 'glmsingle-card-meta', `Mode: HRF #${modeIdx + 1} (${maxCount.toLocaleString()} voxels)`));
  card.append(head);

  const W = 680;
  const H = 170;
  const pad = { l: 54, r: 16, t: 12, b: 30 };
  const plotW = W - pad.l - pad.r;
  const xMap = (i) => pad.l + ((i + 0.5) / hist.length) * plotW;
  const yMap = (y) => pad.t + (1 - y / maxCount) * (H - pad.t - pad.b);
  const yTicks = [0, 0.5, 1].map((t) => Math.round(t * maxCount));
  const xTicks = hist.map((_, i) => ({ value: i, label: String(i + 1) }));

  const svg = makeAxesSvg(W, H, pad, {
    xTicks,
    yTicks,
    xMap,
    yMap,
    xLabel: 'HRF library index (1–20)',
    yLabel: 'Voxels',
    ariaLabel: 'Histogram of selected optimal HRF indices across active voxels.',
  });

  const barW = Math.max(6, (plotW / hist.length) * 0.72);
  const yBase = yMap(0);
  for (let h = 0; h < hist.length; h++) {
    const py = yMap(hist[h]);
    svg.append(
      svgEl('rect', {
        x: (xMap(h) - barW / 2).toFixed(2),
        y: py.toFixed(2),
        width: barW.toFixed(2),
        height: Math.max(0, yBase - py).toFixed(2),
        rx: 2,
        fill: 'var(--nd-color-primary)',
        'fill-opacity': 0.75,
      }),
    );
  }
  card.append(svg);
  return card;
}

function renderStageSummaryTable(result) {
  const wrap = el('div', 'nd-table-scroll');
  const table = el('table', 'nd-data-table');
  const thead = el('thead');
  const hrow = el('tr');
  for (const col of ['Stage', 'Voxels / ROIs', 'Median R² (%)', '95th pct R² (%)', 'Max R² (%)', 'Median d-metric']) {
    hrow.append(el('th', null, col));
  }
  thead.append(hrow);
  table.append(thead);

  const tbody = el('tbody');
  const rows = [
    ['Type A · ON-OFF', result.stageSummary.typea.r2, null, result.finalStage === 'typea'],
    ['Type B · FITHRF', result.stageSummary.typeb.r2, result.stageSummary.typeb.dmetric, result.finalStage === 'typeb'],
    ...(result.stageSummary.typec
      ? [['Type C · + GLMdenoise', result.stageSummary.typec.r2, result.stageSummary.typec.dmetric, result.finalStage === 'typec']]
      : []),
    ...(result.stageSummary.typed
      ? [['Type D · + FracRidge', result.stageSummary.typed.r2, result.stageSummary.typed.dmetric, result.finalStage === 'typed']]
      : []),
  ];

  for (const [label, r2, dm, isFinal] of rows) {
    const tr = el('tr');
    if (isFinal) tr.setAttribute('data-flag', 'active');
    tr.append(el('td', null, isFinal ? `${label} (final)` : label));
    tr.append(el('td', null, String(r2.count.toLocaleString())));
    tr.append(el('td', null, fmt(r2.median, 2)));
    tr.append(el('td', null, fmt(r2.p95, 2)));
    tr.append(el('td', null, fmt(r2.max, 2)));
    tr.append(el('td', null, dm ? fmt(dm.median, 3) : '—'));
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  return wrap;
}

function renderRoiTable(result, selectedIdx, onSelectIndex) {
  const wrap = el('div', 'nd-table-scroll');
  const table = el('table', 'nd-data-table');
  const thead = el('thead');
  const hrow = el('tr');
  for (const col of ['ROI', 'ON-OFF R² (%)', 'Final R² (%)', 'HRF #', 'FRAC', 'Noise pool']) {
    hrow.append(el('th', null, col));
  }
  thead.append(hrow);
  table.append(thead);

  const tbody = el('tbody');
  for (let i = 0; i < result.nRois; i++) {
    const tr = el('tr');
    tr.setAttribute('role', 'button');
    tr.setAttribute('aria-pressed', i === selectedIdx ? 'true' : 'false');
    tr.setAttribute('data-roi-index', String(i));
    if (i === selectedIdx) tr.setAttribute('data-flag', 'selected');
    tr.tabIndex = 0;
    tr.onclick = () => onSelectIndex(i);
    tr.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onSelectIndex(i);
      }
    };
    tr.append(el('td', null, result.labels[i]));
    tr.append(el('td', null, fmt(result.inspectArrays.onoffR2[i], 2)));
    tr.append(el('td', null, fmt(result.inspectArrays.finalR2[i], 2)));
    tr.append(el('td', null, String(result.inspectArrays.hrfIndex[i] + 1)));
    tr.append(el('td', null, result.inspectArrays.fracValue ? fmt(result.inspectArrays.fracValue[i], 2) : '1.00'));
    tr.append(el('td', null, result.inspectArrays.noisePool?.[i] ? 'Yes' : 'No'));
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  return wrap;
}

export function renderDiagnosticsReport(container, outputState, { onSelectIndex }) {
  const { result, selectedIndex } = outputState;
  const idx = selectedIndex >= 0 ? selectedIndex : result.defaultVoxel;
  const activeRoiFocused =
    document.activeElement instanceof Element &&
    container.contains(document.activeElement) &&
    document.activeElement.hasAttribute('data-roi-index');
  const frag = document.createDocumentFragment();

  const notes = el(
    'p',
    'nd-report-notes',
    `${result.diagnostics.numRuns} run(s) · ${result.diagnostics.totalTrials} single trials · ${result.diagnostics.conditions.length} conditions (${result.diagnostics.conditions.join(', ')}) · TR = ${result.diagnostics.tr} s · stimdur = ${result.diagnostics.stimdur} s · brainR2 = ${fmt(result.diagnostics.brainR2, 2)}% · PCs = ${result.diagnostics.pcnum}`,
  );
  frag.append(notes);
  frag.append(renderStageSummaryTable(result));

  const charts = el('div', 'glmsingle-charts');
  const xvalCard = renderXvalCard(result.diagnostics);
  if (xvalCard) charts.append(xvalCard);
  charts.append(renderHrfCard(result, idx));
  const betaCard = renderTrialBetasCard(result, idx);
  if (betaCard) charts.append(betaCard);
  const histCard = renderHrfHistogramCard(result);
  if (histCard) charts.append(histCard);
  frag.append(charts);

  if (result.mode === 'roi') {
    frag.append(renderRoiTable(result, idx, onSelectIndex));
  }

  container.replaceChildren(frag);
  if (activeRoiFocused && result.mode === 'roi') {
    const nextRow = container.querySelector(`tr[data-roi-index="${idx}"]`);
    if (nextRow instanceof HTMLElement) nextRow.focus();
  }
}
