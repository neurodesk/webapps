/**
 * Renders the PhantomKit QA report inside the shared .nd-viewer-report panel:
 * - Unified Measure (Mean / Median / Max) & Error-bar (±SD, ±SE, ±2 SE, ±MAD, IQR, Min–Max, None) controls
 * - Mean & Median T1 IR / T2 MESE relaxometry fits + per-vial curve-fit grids with 95% CI bands
 * - PVP ADC calibration curves + temperature estimation
 * - Per-contrast vial intensity (per-series ADC scaling & ±10% tolerance, FA 0–1 axis, PET Mean/Median/Max)
 * - Raw-contrast SNR (keyed by series ID), b0-pair difference SNR, and interactive pairwise CNR explorer
 * - Vendor parametric map comparison (ADC, T1, T2) with Measure/Error-bar consistency and Δ vs Reference
 * - Multi-session comparison (stable session IDs, common phantom guard, live Group Mean ± SD) &
 *   proportional-date longitudinal drift tracker (Neurodesk JSON/HTML & upstream HTML reports)
 */
import {
  buildLongitudinalCsv,
  buildLongitudinalTrend,
  buildSessionComparison,
  computeErrorBounds,
  detectAdcUnit,
  getDiffusionFormulations,
  inferVendorAdcScale,
  loadCalibrationReference,
  renderCalibrationCurvesSvg,
  renderLongitudinalSvg,
  renderRelaxometryCurveSvg,
  renderSeriesLineSvg,
  renderSessionCompareSvg,
  renderVendorComparisonSvg,
  renderVialComparisonSvg,
} from '@neurodesk/phantomkit';

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val == null || val === false) continue;
    if (key === 'class') node.className = val;
    else if (key === 'text') node.textContent = String(val);
    else if (key.startsWith('on') && typeof val === 'function') node.addEventListener(key.slice(2).toLowerCase(), val);
    else node.setAttribute(key, String(val));
  }
  for (const child of children) {
    if (child == null) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function fmt(val, digits = 2) {
  return Number.isFinite(val) ? val.toFixed(digits) : '—';
}

function fmtPct(val) {
  return Number.isFinite(val) ? `${val >= 0 ? '+' : ''}${val.toFixed(1)}%` : '—';
}

function makeCard(label, value) {
  return el('div', { class: 'pk-stat-card' }, [
    el('span', { class: 'pk-stat-label', text: label }),
    el('span', { class: 'pk-stat-value', text: value }),
  ]);
}

function renderDataTable(headers, rows) {
  const thead = el('thead', {}, [el('tr', {}, headers.map((h) => el('th', { text: h })))]);
  const tbody = el(
    'tbody',
    {},
    rows.map((row) =>
      el(
        'tr',
        { 'data-flag': row.flag || null },
        row.cells.map((cell) => el('td', { text: cell })),
      ),
    ),
  );
  return el('div', { class: 'nd-table-scroll' }, [el('table', { class: 'nd-data-table' }, [thead, tbody])]);
}

function appendSvg(container, svgMarkup) {
  if (!svgMarkup) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = svgMarkup;
  if (wrap.firstElementChild) {
    container.append(wrap.firstElementChild);
  }
}

function resolveSeriesAdcScale(seriesStatsEntry) {
  if (seriesStatsEntry.computed) {
    return { scale: 1000, unit: 'mm^2/s' };
  }
  if (seriesStatsEntry.role === 'vendor_adc') {
    return inferVendorAdcScale(seriesStatsEntry.rows);
  }
  const detected = detectAdcUnit(
    seriesStatsEntry.rows.filter((r) => r.vial?.toLowerCase() !== 'noise' && r.count > 0).map((r) => r.mean),
  );
  return { scale: detected.scaleTo1e3, unit: detected.unit };
}

function collectUnionTemperatures(phantom) {
  const set = new Set();
  for (const metric of ['T1', 'T2', 'ADC']) {
    const ref = loadCalibrationReference(phantom, metric);
    for (const t of ref?.temperatures || []) {
      set.add(String(t));
    }
  }
  return Array.from(set).sort((a, b) => Number(a) - Number(b));
}

function renderMultiSessionSection(container, multiState, callbacks, reportInput) {
  const {
    sessions = [],
    metric = 'T1',
    selectedSessionIds = null,
    selectedVial = 'ALL',
    visibleLongitudinalVials = null,
    referenceTemp = null,
    sectionOpen = null,
  } = multiState || {};

  const shouldBeOpen = sectionOpen != null ? Boolean(sectionOpen) : sessions.length >= 2;
  const details = el('details', { class: 'nd-sidebar-section nd-report-form', id: 'longitudinalSection', open: shouldBeOpen ? '' : null });
  details.addEventListener('toggle', () => {
    callbacks.onHistoryStateChange?.({ sectionOpen: details.open }, { rerender: false });
  });
  details.append(el('summary', { class: 'nd-section-title', text: 'Multi-session compare & longitudinal drift' }));
  const body = el('div', { class: 'nd-section-content' });

  const loaderRow = el('div', { class: 'nd-report-controls' });
  const fileInput = reportInput ?? el('input', {
    id: 'longitudinalInput',
    type: 'file',
    'data-neurodesk-input': 'metadata',
    accept: '.json,.html,.htm',
    multiple: '',
  });
  fileInput.onchange = () => {
    const files = Array.from(fileInput.files);
    fileInput.value = '';
    if (files.length) callbacks.onLoadHistoryFiles?.(files);
  };
  loaderRow.append(
    el('label', { class: 'nd-file nd-file-button', for: 'longitudinalInput' }, [
      fileInput,
      el('span', { text: 'Add reports (JSON or HTML)…' }),
    ]),
  );

  const availableMetrics = Array.from(new Set(sessions.flatMap((s) => Object.keys(s.metrics || {}))));
  const activeMetric = availableMetrics.includes(metric) ? metric : availableMetrics[0] || 'T1';

  if (availableMetrics.length) {
    const metricSelect = el(
      'select',
      {
        id: 'longitudinalMetricSelect',
        'aria-label': 'Comparison metric',
        onChange: (e) => callbacks.onHistoryStateChange?.({ metric: e.target.value }),
      },
      availableMetrics.map((m) => el('option', { value: m, selected: m === activeMetric ? '' : null, text: m })),
    );
    loaderRow.append(el('div', { class: 'nd-field' }, [el('label', { for: 'longitudinalMetricSelect', text: 'Metric' }), metricSelect]));
  }

  if (sessions.length > 0) {
    const clearBtn = el('button', {
      class: 'nd-btn nd-btn-secondary nd-btn-sm',
      type: 'button',
      text: 'Clear imported reports',
      onClick: () => callbacks.onClearHistory?.(),
    });
    loaderRow.append(clearBtn);
  }
  body.append(loaderRow);

  if (sessions.length === 0) {
    body.append(
      el('p', {
        class: 'nd-report-notes',
        text: 'Load two or more exported qa_report.json, qa_report.html, or upstream PhantomKit HTML reports to compare sessions, compute live group means, and track drift over scan dates.',
      }),
    );
    details.append(body);
    container.append(details);
    return;
  }

  const eligibleSessions = sessions.filter((s) => s.metrics?.[activeMetric]);
  if (eligibleSessions.length === 0) {
    body.append(el('p', { class: 'nd-report-notes', text: `Loaded ${sessions.length} report(s), but none contain ${activeMetric} measurements.` }));
    details.append(body);
    container.append(details);
    return;
  }

  // Stable session IDs: null means all sessions checked by default; empty Set is allowed (no group mean).
  const activeIdSet =
    selectedSessionIds instanceof Set ? selectedSessionIds : new Set(eligibleSessions.map((s) => s.id));

  const toggleRow = el('div', { class: 'nd-viewer-actions' });
  const allChecked = eligibleSessions.every((s) => activeIdSet.has(s.id));
  toggleRow.append(
    el('button', {
      id: 'toggleAllMeanBtn',
      class: 'nd-btn nd-btn-secondary nd-btn-sm',
      type: 'button',
      text: allChecked ? 'Clear all in mean' : 'Include all in mean',
      onClick: () => {
        const next = new Set(activeIdSet);
        for (const s of eligibleSessions) {
          if (allChecked) next.delete(s.id);
          else next.add(s.id);
        }
        callbacks.onHistoryStateChange?.({ selectedSessionIds: next });
      },
    }),
  );
  eligibleSessions.forEach((sess) => {
    const checked = activeIdSet.has(sess.id);
    const cb = el('input', {
      type: 'checkbox',
      checked: checked ? '' : null,
      'data-session-id': sess.id,
      onChange: () => {
        const next = new Set(activeIdSet);
        if (checked) next.delete(sess.id);
        else next.add(sess.id);
        callbacks.onHistoryStateChange?.({ selectedSessionIds: next });
      },
    });
    toggleRow.append(
      el('label', { class: 'nd-check' }, [cb, el('span', { text: `${sess.label}${sess.dateStr ? ` (${sess.dateStr})` : ' (undated)'}` })]),
    );
  });
  body.append(toggleRow);

  const comparison = buildSessionComparison(eligibleSessions, {
    metric: activeMetric,
    selectedIds: activeIdSet,
    referenceTemp,
  });
  if (comparison) {
    if (comparison.mixedPhantoms) {
      body.append(
        el('p', {
          class: 'nd-message warning',
          text: `Loaded sessions span multiple phantoms (${comparison.phantomsFound.join(', ')}); Group Mean and calibration references require a single phantom model.`,
        }),
      );
    }
    const checkedCount = comparison.sessions.filter((s) => s.includedInGroupMean).length;
    body.append(
      el('p', {
        class: 'nd-report-notes',
        text: `Multi-session ${activeMetric} comparison (${comparison.sessions.length} session(s); Group Mean includes ${checkedCount} checked session(s)).`,
      }),
    );
    appendSvg(body, renderSessionCompareSvg(comparison));
  }

  const trend = buildLongitudinalTrend(eligibleSessions, {
    metric: activeMetric,
    referenceTemp,
  });
  if (trend) {
    if (trend.nUndatedSessions > 0) {
      body.append(
        el('p', {
          class: 'nd-message warning',
          text: `${trend.nUndatedSessions} session(s) have no scan date and are excluded from drift slope and % change; set Scan date in Advanced settings before running QA.`,
        }),
      );
    }

    const vialRow = el('div', { class: 'nd-report-controls' });
    const activeVial = selectedVial === 'ALL' || trend.vials.includes(selectedVial) ? selectedVial : 'ALL';
    const defaultVisible = new Set(trend.vials.slice(0, 8));
    const activeVialSet =
      visibleLongitudinalVials instanceof Set ? visibleLongitudinalVials : defaultVisible;
    const vialSel = el(
      'select',
      {
        id: 'longitudinalVialSelect',
        'aria-label': 'Longitudinal vial filter',
        onChange: (e) => callbacks.onHistoryStateChange?.({ selectedVial: e.target.value }),
      },
      [
        el('option', { value: 'ALL', selected: activeVial === 'ALL' ? '' : null, text: 'All vials (toggle below)' }),
        ...trend.vials.map((v) => el('option', { value: v, selected: v === activeVial ? '' : null, text: `Vial ${v}` })),
      ],
    );
    vialRow.append(el('div', { class: 'nd-field' }, [el('label', { for: 'longitudinalVialSelect', text: 'Longitudinal vial' }), vialSel]));
    vialRow.append(
      el('button', {
        id: 'downloadLongitudinalCsvBtn',
        class: 'nd-btn nd-btn-secondary nd-btn-sm',
        type: 'button',
        text: 'Download longitudinal CSV',
        onClick: () => callbacks.onDownloadLongitudinalCsv?.(buildLongitudinalCsv(trend), activeMetric),
      }),
    );
    body.append(vialRow);

    if (activeVial === 'ALL' && trend.vials.length > 1) {
      const vialToggleRow = el('div', { class: 'nd-viewer-actions' });
      const allVialsOn = trend.vials.every((v) => activeVialSet.has(v));
      vialToggleRow.append(
        el('button', {
          class: 'nd-btn nd-btn-secondary nd-btn-sm',
          type: 'button',
          text: allVialsOn ? 'Reset top 8 vials' : 'Show all vials',
          onClick: () => {
            const next = allVialsOn ? new Set(trend.vials.slice(0, 8)) : new Set(trend.vials);
            callbacks.onHistoryStateChange?.({ visibleLongitudinalVials: next });
          },
        }),
      );
      const vialSymbols = ['●', '■', '▲', '◆', '▼', '✚', '⬟', '★'];
      trend.vials.forEach((v, idx) => {
        const on = activeVialSet.has(v);
        const cb = el('input', {
          type: 'checkbox',
          checked: on ? '' : null,
          onChange: () => {
            const next = new Set(activeVialSet);
            if (on) next.delete(v);
            else next.add(v);
            callbacks.onHistoryStateChange?.({ visibleLongitudinalVials: next });
          },
        });
        vialToggleRow.append(el('label', { class: 'nd-check' }, [cb, el('span', { text: `${vialSymbols[idx % vialSymbols.length]} ${v}` })]));
      });
      body.append(vialToggleRow);
    }

    if (trend.nDatedSessions >= 1) {
      appendSvg(body, renderLongitudinalSvg(trend, { selectedVial: activeVial, visibleVials: activeVialSet }));
    }
    body.append(
      renderDataTable(
        ['Vial', 'Dated / Total', 'Baseline', 'Latest', '% Change', 'Slope / mo', 'CV %', 'Ref'],
        trend.vials.map((v) => {
          const d = trend.driftByVial[v];
          return {
            flag: Number.isFinite(d?.pctChange) && Math.abs(d.pctChange) > 10 ? 'warn' : null,
            cells: [
              v,
              `${d?.nDated ?? 0} / ${d?.n ?? 0}`,
              fmt(d?.baseline, 2),
              fmt(d?.latest, 2),
              fmtPct(d?.pctChange),
              fmt(d?.slopePerMonth, 3),
              Number.isFinite(d?.cvPct) ? `${fmt(d.cvPct, 2)}%` : '—',
              fmt(d?.reference, 2),
            ],
          };
        }),
      ),
    );
  }

  details.append(body);
  container.append(details);
}

export function renderPhantomReport(container, state, callbacks = {}) {
  const prevScrollTop = container.scrollTop;
  // The shell associates picked files with their input node across report redraws.
  const reportInput = container.querySelector('#longitudinalInput');
  container.replaceChildren();
  const multiState = callbacks.multiSessionState || { sessions: [] };

  if (!state || !state.seriesStats?.length) {
    container.append(
      el('p', {
        class: 'nd-report-notes',
        text: 'Run Phantom QA to view per-vial statistics, relaxometry fits, SNR/CNR, and calibration charts — or load saved QA reports below for longitudinal analysis.',
      }),
    );
    renderMultiSessionSection(container, multiState, callbacks, reportInput);
    container.scrollTop = prevScrollTop;
    return;
  }

  const {
    phantom,
    seriesStats,
    analytics,
    dwiSummary = null,
    dwiPreprocessing = null,
    snrCnr = null,
    rawSnrCnr = null,
    diffSnr = null,
    rawDiffSnr = null,
    vendorComparisons = [],
    hiddenVendorSeries = null,
    referenceTemperatureC,
    selectedSeriesIdx = 0,
    selectedSnrContrastIdx = null,
    measure = 'mean',
    errMode = 'sd',
    cnrVial1 = null,
    cnrVial2 = null,
    diffPairKey = null,
    templateSimilarity = null,
    warnings = [],
  } = state;

  const isPet = phantom === 'PET';
  const activeMeasure = !isPet && measure === 'max' ? 'mean' : measure;
  const activeStats = seriesStats[selectedSeriesIdx] || seriesStats[0];
  const t1Ref = loadCalibrationReference(phantom, 'T1');
  const t2Ref = loadCalibrationReference(phantom, 'T2');
  const adcRef = loadCalibrationReference(phantom, 'ADC');
  const tempKey =
    referenceTemperatureC != null && referenceTemperatureC !== ''
      ? String(referenceTemperatureC)
      : t1Ref?.defaultTemp || adcRef?.defaultTemp || '20';

  const controlsRow = el('div', { class: 'nd-report-controls' });

  const seriesSelect = el(
    'select',
    {
      id: 'reportSeriesSelect',
      'aria-label': 'Active contrast series',
      onChange: (event) => callbacks.onSeriesChange?.(Number(event.target.value)),
    },
    seriesStats.map((s, idx) =>
      el('option', {
        value: String(idx),
        selected: idx === selectedSeriesIdx ? '' : null,
        text: `${s.name}${s.totalVolumes > 1 ? ` [vol ${s.volumeIndex}]` : ''} (${s.role}${s.paramMs != null ? ` · ${s.paramMs} ms` : ''})`,
      }),
    ),
  );
  controlsRow.append(el('div', { class: 'nd-field' }, [el('label', { for: 'reportSeriesSelect', text: 'Series' }), seriesSelect]));

  const measureOpts = isPet ? ['mean', 'median', 'max'] : ['mean', 'median'];
  const measureSelect = el(
    'select',
    {
      id: 'reportMeasureSelect',
      'aria-label': 'Summary measure',
      onChange: (event) => callbacks.onMeasureChange?.(event.target.value),
    },
    measureOpts.map((m) =>
      el('option', {
        value: m,
        selected: m === activeMeasure ? '' : null,
        text: m[0].toUpperCase() + m.slice(1),
      }),
    ),
  );
  controlsRow.append(el('div', { class: 'nd-field' }, [el('label', { for: 'reportMeasureSelect', text: 'Measure' }), measureSelect]));

  const errOptions = [
    ['sd', '±SD'],
    ['se', '±SE'],
    ['2se', '±2 SE'],
    ['mad', '±MAD'],
    ['iqr', 'IQR (P25–P75)'],
    ['minmax', 'Min–Max'],
    ['none', 'None'],
  ];
  const errSelect = el(
    'select',
    {
      id: 'reportErrSelect',
      'aria-label': 'Error bar style',
      onChange: (event) => callbacks.onErrModeChange?.(event.target.value),
    },
    errOptions.map(([val, label]) => el('option', { value: val, selected: val === errMode ? '' : null, text: label })),
  );
  controlsRow.append(el('div', { class: 'nd-field' }, [el('label', { for: 'reportErrSelect', text: 'Error bars' }), errSelect]));

  const temps = collectUnionTemperatures(phantom);
  if (temps.length) {
    const tempSelect = el(
      'select',
      {
        id: 'reportTempSelect',
        'aria-label': 'Reference temperature',
        onChange: (event) => callbacks.onTempChange?.(Number(event.target.value)),
      },
      temps.map((t) =>
        el('option', {
          value: String(t),
          selected: String(t) === tempKey ? '' : null,
          text: `${t} °C`,
        }),
      ),
    );
    controlsRow.append(el('div', { class: 'nd-field' }, [el('label', { for: 'reportTempSelect', text: 'Reference temp' }), tempSelect]));
  }
  container.append(controlsRow);

  if (warnings.length) {
    for (const msg of warnings) {
      container.append(el('p', { class: 'nd-message warning', text: msg }));
    }
  }

  // Summary strip
  const measuredVials = activeStats.rows.filter((r) => r.count > 0 && r.vial.toLowerCase() !== 'noise');
  const meanSnrRows = measuredVials.filter((r) => Number.isFinite(r.snr));
  const meanSnr = meanSnrRows.length ? meanSnrRows.reduce((acc, r) => acc + r.snr, 0) / meanSnrRows.length : NaN;
  const summaryCards = [
    makeCard('Phantom', phantom),
    makeCard('Vials measured', `${measuredVials.length} / ${activeStats.rows.filter((r) => r.vial.toLowerCase() !== 'noise').length}`),
    makeCard('Analytics engine', analytics?.engine || 'js'),
  ];
  if (templateSimilarity) {
    const label = templateSimilarity.lowFit ? 'Template fit (low)' : 'Template fit';
    summaryCards.push(
      makeCard(label, `Dice ${fmt(templateSimilarity.foregroundDice, 2)} · r ${fmt(templateSimilarity.pearsonR, 2)}`),
    );
  }
  if (dwiSummary) {
    summaryCards.push(makeCard('DWI model', `${dwiSummary.method} (${dwiSummary.shell})`));
  }
  if (dwiPreprocessing) {
    const parts = [...(dwiPreprocessing.steps || [])];
    if (dwiPreprocessing.t1CoregisteredToDwi) parts.push('T1→DWI');
    if (parts.length) {
      summaryCards.push(makeCard('DWI preproc', parts.join(', ')));
    }
  }
  if (Number.isFinite(meanSnr)) {
    summaryCards.push(makeCard(snrCnr?.rayleighCorrection ? 'Mean SNR (Rayleigh)' : 'Mean vial SNR', fmt(meanSnr, 1)));
  }
  if (analytics?.temperature?.consensus) {
    const c = analytics.temperature.consensus;
    summaryCards.push(makeCard('Est. temperature', `${fmt(c.weightedMeanC, 2)} ± ${fmt(c.uncertaintyC, 2)} °C`));
  }
  container.append(el('div', { class: 'pk-summary-grid' }, summaryCards));

  // T2 Relaxometry section
  const useT2Median = activeMeasure === 'median' && Boolean(analytics?.t2FitsMedian?.length);
  const activeT2Fits = useT2Median ? analytics.t2FitsMedian : analytics?.t2Fits || [];
  if (activeT2Fits.length) {
    const refVals = t2Ref?.valuesByTemp?.[tempKey] || null;
    const fitMeasureLabel = useT2Median ? 'median' : 'mean';
    const fitErrNote = errMode === 'none' ? 'error bars hidden' : 'bars show curve-fit ±SE';
    container.append(
      el('p', {
        class: 'nd-report-notes',
        text: `T2 spin-echo mono-exponential fits (${fitMeasureLabel} measure · ${activeT2Fits.filter((f) => f.status === 'ok').length} vials, ref ${tempKey} °C · ${fitErrNote}).`,
      }),
    );
    appendSvg(
      container,
      renderVialComparisonSvg({
        rows: activeT2Fits.filter((f) => f.status === 'ok').map((f) => ({ vial: f.vial, value: f.T2_ms, std: errMode === 'none' ? 0 : f.T2_se_ms })),
        referenceByVial: refVals,
        yLabel: 'T2 (ms)',
        title: 'Fitted T2 vs reference',
      }),
    );
    const grid = el('div', { class: 'pk-curve-grid' });
    for (const fit of activeT2Fits.filter((f) => f.status === 'ok')) {
      appendSvg(grid, renderRelaxometryCurveSvg(fit, { metric: 'T2', xLabel: 'TE (ms)', referenceValue: refVals?.[fit.vial] }));
    }
    container.append(grid);
    container.append(
      renderDataTable(
        ['Vial', 'Status', `T2 ${fitMeasureLabel} (ms)`, 'SE (ms)', 'R²', `Ref ${tempKey}°C`, '% Error'],
        activeT2Fits.map((fit) => {
          const ref = refVals?.[fit.vial];
          const pct = Number.isFinite(fit.T2_ms) && Number.isFinite(ref) && ref !== 0 ? ((fit.T2_ms - ref) / ref) * 100 : NaN;
          return {
            flag: fit.status !== 'ok' || (Number.isFinite(pct) && Math.abs(pct) > 10) ? 'warn' : null,
            cells: [fit.vial, fit.status, fmt(fit.T2_ms, 2), fmt(fit.T2_se_ms, 2), fmt(fit.R2, 4), fmt(ref, 1), fmtPct(pct)],
          };
        }),
      ),
    );
  }

  // T1 Relaxometry section
  const useT1Median = activeMeasure === 'median' && Boolean(analytics?.t1FitsMedian?.length);
  const activeT1Fits = useT1Median ? analytics.t1FitsMedian : analytics?.t1Fits || [];
  if (activeT1Fits.length) {
    const refVals = t1Ref?.valuesByTemp?.[tempKey] || null;
    const fitMeasureLabel = useT1Median ? 'median' : 'mean';
    const fitErrNote = errMode === 'none' ? 'error bars hidden' : 'bars show curve-fit ±SE';
    container.append(
      el('p', {
        class: 'nd-report-notes',
        text: `T1 inversion-recovery magnitude fits (${fitMeasureLabel} measure · ${activeT1Fits.filter((f) => f.status === 'ok').length} vials, ref ${tempKey} °C · ${fitErrNote}).`,
      }),
    );
    appendSvg(
      container,
      renderVialComparisonSvg({
        rows: activeT1Fits.filter((f) => f.status === 'ok').map((f) => ({ vial: f.vial, value: f.T1_ms, std: errMode === 'none' ? 0 : f.T1_se_ms })),
        referenceByVial: refVals,
        yLabel: 'T1 (ms)',
        title: 'Fitted T1 vs reference',
      }),
    );
    const grid = el('div', { class: 'pk-curve-grid' });
    for (const fit of activeT1Fits.filter((f) => f.status === 'ok')) {
      appendSvg(grid, renderRelaxometryCurveSvg(fit, { metric: 'T1', xLabel: 'TI (ms)', referenceValue: refVals?.[fit.vial] }));
    }
    container.append(grid);
    container.append(
      renderDataTable(
        ['Vial', 'Status', `T1 ${fitMeasureLabel} (ms)`, 'SE (ms)', 'R²', `Ref ${tempKey}°C`, '% Error'],
        activeT1Fits.map((fit) => {
          const ref = refVals?.[fit.vial];
          const pct = Number.isFinite(fit.T1_ms) && Number.isFinite(ref) && ref !== 0 ? ((fit.T1_ms - ref) / ref) * 100 : NaN;
          return {
            flag: fit.status !== 'ok' || (Number.isFinite(pct) && Math.abs(pct) > 10) ? 'warn' : null,
            cells: [fit.vial, fit.status, fmt(fit.T1_ms, 1), fmt(fit.T1_se_ms, 1), fmt(fit.R2, 4), fmt(ref, 1), fmtPct(pct)],
          };
        }),
      ),
    );
  }

  // ADC Calibration Curves & Temperature Estimation
  if (analytics?.temperature?.estimates?.length) {
    const estimates = analytics.temperature.estimates;
    const unitLabel = analytics.temperature.detectedUnit ? ` · detected input unit: ${analytics.temperature.detectedUnit}` : '';
    container.append(
      el('p', {
        class: 'nd-report-notes',
        text: `ADC temperature calibration & PVP curves (polynomial inversion with Monte Carlo uncertainty${unitLabel}).`,
      }),
    );
    appendSvg(
      container,
      renderCalibrationCurvesSvg({
        formulations: getDiffusionFormulations(),
        temperatureResult: analytics.temperature,
        title: 'PVP ADC calibration curves vs temperature',
      }),
    );
    container.append(
      renderDataTable(
        ['Vial', 'Formulation', 'Status', 'ADC (×10⁻³ mm²/s)', 'Est. Temp (°C)', '±1σ (°C)'],
        estimates.map((est) => ({
          flag: est.status !== 'ok' ? 'warn' : null,
          cells: [est.vial, est.formulation, est.status, fmt(est.measured, 4), fmt(est.temperature, 2), fmt(est.temp_unc, 2)],
        })),
      ),
    );
  }

  // Active series per-vial ROI statistics chart & table (always per-series ADC scaling!)
  const isAdc = activeStats.role === 'adc' || activeStats.role === 'vendor_adc';
  const isFa = activeStats.role === 'fa';
  const refForActive = isAdc ? adcRef?.valuesByTemp?.[tempKey] || null : null;
  const activeAdcUnit = isAdc ? resolveSeriesAdcScale(activeStats) : { scale: 1, unit: '' };
  const digits = isAdc ? 5 : isFa ? 4 : 2;
  const chartRows = activeStats.rows
    .filter((r) => r.count > 0 && r.vial.toLowerCase() !== 'noise')
    .map((r) => {
      const bounds = computeErrorBounds(r, activeMeasure, errMode, activeAdcUnit.scale);
      return {
        vial: r.vial,
        value: bounds.y,
        yMin: bounds.yMin,
        yMax: bounds.yMax,
      };
    });

  container.append(
    el('p', {
      class: 'nd-report-notes',
      text: `Per-vial ROI statistics for ${activeStats.name} (${activeMeasure}, error bars: ${errMode}${isAdc ? ` · unit: ${activeAdcUnit.unit}` : ''}).`,
    }),
  );
  appendSvg(
    container,
    renderVialComparisonSvg({
      rows: chartRows,
      referenceByVial: refForActive,
      yLabel: isAdc
        ? 'ADC (×10⁻³ mm²/s)'
        : isFa
          ? 'Fractional Anisotropy (FA)'
          : isPet
            ? 'Activity'
            : `${activeMeasure[0].toUpperCase() + activeMeasure.slice(1)} intensity`,
      title: `Per-vial signal for ${activeStats.name}`,
      fixedYRange: isFa ? [0, 1] : null,
      showToleranceBands: isAdc && Boolean(refForActive),
    }),
  );
  container.append(
    renderDataTable(
      ['Vial', 'Formulation', 'Voxels', 'Mean', 'SD', 'Median', 'Max', 'IQR (P25–P75)', 'MAD', 'SNR'],
      activeStats.rows.map((r) => ({
        flag: r.count === 0 ? 'warn' : null,
        cells: [
          r.vial,
          r.formulation || '—',
          String(r.count),
          fmt(r.mean, digits),
          fmt(r.std, digits),
          fmt(r.median, digits),
          fmt(r.max, digits),
          Number.isFinite(r.p25) && Number.isFinite(r.p75) ? `${fmt(r.p25, digits)}–${fmt(r.p75, digits)}` : '—',
          fmt(activeMeasure === 'median' ? r.median_mad : r.mean_mad, digits),
          fmt(r.snr, 1),
        ],
      })),
    ),
  );

  // SNR, b0-Difference SNR & Pairwise CNR Explorer (strictly keyed by seriesKey)
  if (snrCnr || diffSnr) {
    const snrSection = el('details', { class: 'nd-sidebar-section', id: 'snrCnrSection', open: '' });
    snrSection.append(el('summary', { class: 'nd-section-title', text: 'SNR, b0-difference SNR & pairwise CNR' }));
    const snrBody = el('div', { class: 'nd-section-content' });

    if (snrCnr && snrCnr.vials.length >= 2 && snrCnr.contrasts.length > 0) {
      const activeKey = `${activeStats.id}:${activeStats.volumeIndex ?? 0}`;
      const matchedIdx = Array.isArray(snrCnr.seriesKeys) ? snrCnr.seriesKeys.indexOf(activeKey) : -1;
      const defaultIdx = matchedIdx >= 0 ? matchedIdx : 0;
      const cIdx =
        Number.isInteger(selectedSnrContrastIdx) && selectedSnrContrastIdx >= 0 && selectedSnrContrastIdx < snrCnr.contrasts.length
          ? selectedSnrContrastIdx
          : defaultIdx;

      if (snrCnr.contrasts.length > 1) {
        const snrSelRow = el('div', { class: 'nd-report-controls' });
        snrSelRow.append(
          el('div', { class: 'nd-field' }, [
            el('label', { for: 'snrContrastSelect', text: 'SNR contrast / DWI volume' }),
            el(
              'select',
              {
                id: 'snrContrastSelect',
                onChange: (e) => callbacks.onSnrContrastChange?.(Number(e.target.value)),
              },
              snrCnr.contrasts.map((lbl, idx) => el('option', { value: String(idx), selected: idx === cIdx ? '' : null, text: lbl })),
            ),
          ]),
        );
        snrBody.append(snrSelRow);
      }

      const snrRows = snrCnr.vials.map((v, idx) => ({ vial: v, value: snrCnr.snr[cIdx]?.[idx] ?? NaN }));
      const rawSnrRows =
        rawSnrCnr && rawSnrCnr.snr[cIdx]
          ? rawSnrCnr.vials.map((v, idx) => ({ vial: v, value: rawSnrCnr.snr[cIdx]?.[idx] ?? NaN }))
          : null;
      const hasRawSnrOverlay = Boolean(
        rawSnrRows &&
          rawSnrRows.some(
            (r, idx) =>
              Number.isFinite(r.value) &&
              (!Number.isFinite(snrRows[idx]?.value) || Math.abs(r.value - snrRows[idx].value) > 1e-6),
          ),
      );
      if (snrRows.some((r) => Number.isFinite(r.value)) || (rawSnrRows && rawSnrRows.some((r) => Number.isFinite(r.value)))) {
        snrBody.append(
          el('p', {
            class: 'nd-report-notes',
            text: `Per-vial SNR for ${snrCnr.contrasts[cIdx]}${snrCnr.rayleighCorrection ? ' · Rayleigh ×0.655 corrected' : ''}${hasRawSnrOverlay ? ' · bars = Preprocessed, open circles = Raw DWI' : ''}.`,
          }),
        );
        appendSvg(
          snrBody,
          renderVialComparisonSvg({
            rows: snrRows.some((r) => Number.isFinite(r.value)) ? snrRows : rawSnrRows,
            secondaryRows: hasRawSnrOverlay && snrRows.some((r) => Number.isFinite(r.value)) ? rawSnrRows : null,
            primaryLabel: hasRawSnrOverlay ? 'Preprocessed' : 'SNR',
            secondaryLabel: 'Raw DWI',
            yLabel: 'SNR',
            title: `Per-vial SNR (${snrCnr.contrasts[cIdx]})`,
          }),
        );
      }

      const v1 = cnrVial1 && snrCnr.vials.includes(cnrVial1) ? cnrVial1 : snrCnr.vials[0];
      const v2 = cnrVial2 && snrCnr.vials.includes(cnrVial2) && cnrVial2 !== v1 ? cnrVial2 : snrCnr.vials[1];
      const cnrControls = el('div', { class: 'nd-report-controls' });
      cnrControls.append(
        el('div', { class: 'nd-field' }, [
          el('label', { for: 'cnrVial1Select', text: 'CNR Vial 1' }),
          el(
            'select',
            {
              id: 'cnrVial1Select',
              onChange: (e) => callbacks.onCnrChange?.(e.target.value, v2),
            },
            snrCnr.vials.map((v) => el('option', { value: v, selected: v === v1 ? '' : null, text: v })),
          ),
        ]),
        el('div', { class: 'nd-field' }, [
          el('label', { for: 'cnrVial2Select', text: 'CNR Vial 2' }),
          el(
            'select',
            {
              id: 'cnrVial2Select',
              onChange: (e) => callbacks.onCnrChange?.(v1, e.target.value),
            },
            snrCnr.vials.map((v) => el('option', { value: v, selected: v === v2 ? '' : null, text: v })),
          ),
        ]),
      );
      snrBody.append(cnrControls);

      const pairVals = snrCnr.cnr[v1]?.[v2] || snrCnr.cnr[v2]?.[v1] || snrCnr.contrasts.map(() => 0);
      const rawPairVals = rawSnrCnr ? rawSnrCnr.cnr[v1]?.[v2] || rawSnrCnr.cnr[v2]?.[v1] || null : null;
      const hasRawCnrOverlay = Boolean(
        rawPairVals &&
          rawPairVals.some(
            (val, idx) =>
              Number.isFinite(val) && (!Number.isFinite(pairVals[idx]) || Math.abs(val - pairVals[idx]) > 1e-6),
          ),
      );
      appendSvg(
        snrBody,
        renderSeriesLineSvg({
          labels: snrCnr.contrasts,
          values: pairVals,
          secondaryValues: hasRawCnrOverlay ? rawPairVals : null,
          primaryLabel: hasRawCnrOverlay ? 'Preprocessed' : 'CNR',
          secondaryLabel: 'Raw DWI',
          yLabel: `CNR (${v1} vs ${v2})`,
          title: `Pairwise CNR: ${v1} vs ${v2}`,
        }),
      );
    }

    if (diffSnr && Object.keys(diffSnr.pairs || {}).length > 0) {
      const pairKeys = Object.keys(diffSnr.pairs);
      const activeKey = diffPairKey && diffSnr.pairs[diffPairKey] ? diffPairKey : pairKeys[0];
      const pairCtrl = el('div', { class: 'nd-report-controls' });
      pairCtrl.append(
        el('div', { class: 'nd-field' }, [
          el('label', { for: 'diffSnrPairSelect', text: 'b0 difference pair' }),
          el(
            'select',
            {
              id: 'diffSnrPairSelect',
              onChange: (e) => callbacks.onDiffPairChange?.(e.target.value),
            },
            pairKeys.map((pk) => el('option', { value: pk, selected: pk === activeKey ? '' : null, text: `b0 pair ${pk.replace('_', ' vs ')}` })),
          ),
        ]),
      );
      snrBody.append(pairCtrl);
      const diffRows = diffSnr.vials
        .map((v, idx) => ({ vial: v, value: diffSnr.pairs[activeKey][idx] }))
        .filter((r) => r.vial.toLowerCase() !== 'noise' && Number.isFinite(r.value));
      const rawDiffRows =
        rawDiffSnr && rawDiffSnr.pairs?.[activeKey]
          ? rawDiffSnr.vials
              .map((v, idx) => ({ vial: v, value: rawDiffSnr.pairs[activeKey][idx] }))
              .filter((r) => r.vial.toLowerCase() !== 'noise' && Number.isFinite(r.value))
          : null;
      appendSvg(
        snrBody,
        renderVialComparisonSvg({
          rows: diffRows,
          secondaryRows: rawDiffRows,
          primaryLabel: rawDiffRows ? 'Preprocessed' : 'b0 diff SNR',
          secondaryLabel: 'Raw DWI',
          yLabel: 'b0 diff SNR',
          title: `b0-pair difference SNR (${activeKey})`,
        }),
      );
    }

    snrSection.append(snrBody);
    container.append(snrSection);
  }

  // Vendor Parametric Map Comparison (Measure + Error-bar synchronized + series toggles + viewer switch)
  if (vendorComparisons.length > 0) {
    const vcSection = el('details', { class: 'nd-sidebar-section', id: 'vendorCompareSection', open: '' });
    vcSection.append(el('summary', { class: 'nd-section-title', text: 'Vendor parametric map comparison' }));
    const vcBody = el('div', { class: 'nd-section-content' });
    const hiddenSet = hiddenVendorSeries instanceof Set ? hiddenVendorSeries : new Set();

    for (const comp of vendorComparisons) {
      const seriesItems = [
        { key: `${comp.metric}:PhantomKit`, label: 'PhantomKit' },
        ...comp.vendors.map((v, vIdx) => ({ key: `${comp.metric}:vendor:${v.seriesId || vIdx}`, label: v.label })),
      ];
      if (Object.values(comp.referenceByVial || {}).some(Number.isFinite)) {
        seriesItems.push({ key: `${comp.metric}:Reference`, label: 'Reference' });
      }
      const vcToggleRow = el('div', { class: 'nd-report-controls' });
      const anyHidden = seriesItems.some((item) => hiddenSet.has(item.key));
      vcToggleRow.append(
        el('button', {
          class: 'nd-btn nd-btn-secondary nd-btn-sm',
          type: 'button',
          text: anyHidden ? 'Show all series' : 'Hide all series',
          onClick: () => {
            const next = new Set(hiddenSet);
            if (anyHidden) {
              for (const item of seriesItems) next.delete(item.key);
            } else {
              for (const item of seriesItems) next.add(item.key);
            }
            callbacks.onVendorSeriesToggle?.(next);
          },
        }),
      );
      for (const item of seriesItems) {
        const visible = !hiddenSet.has(item.key);
        const cb = el('input', {
          type: 'checkbox',
          checked: visible ? '' : null,
          onChange: () => {
            const next = new Set(hiddenSet);
            if (visible) next.add(item.key);
            else next.delete(item.key);
            callbacks.onVendorSeriesToggle?.(next);
          },
        });
        vcToggleRow.append(el('label', { class: 'nd-check' }, [cb, el('span', { text: item.label })]));
      }
      for (const vnd of comp.vendors) {
        vcToggleRow.append(
          el('button', {
            class: 'nd-btn nd-btn-secondary nd-btn-sm',
            type: 'button',
            text: `View ${vnd.label} in 3-Plane`,
            onClick: () => callbacks.onViewSeriesInViewer?.(vnd.seriesId, vnd.label),
          }),
        );
      }
      vcBody.append(vcToggleRow);

      const summaryText = comp.vendors
        .map(
          (v) =>
            `${v.label} (${v.detectedUnit}, ${comp.measure}): mean |% diff| = ${fmt(v.meanAbsPctDiff, 2)}%, bias = ${fmt(v.meanBias, 2)} ${comp.units}, r = ${fmt(v.pearsonR, 4)}`,
        )
        .join(' · ');
      vcBody.append(el('p', { class: 'nd-report-notes', text: `${comp.metric} comparison — ${summaryText}` }));
      appendSvg(
        vcBody,
        renderVendorComparisonSvg(comp, {
          measure: activeMeasure === 'median' ? 'median' : 'mean',
          errMode,
          hiddenKeys: hiddenSet,
        }),
      );

      const vcDigits = comp.metric === 'ADC' ? 4 : 1;
      for (const vnd of comp.vendors) {
        vcBody.append(
          renderDataTable(
            [
              'Vial',
              `PhantomKit (${comp.units})`,
              `${vnd.label} (${comp.units})`,
              `Ref ${comp.referenceTemp || tempKey}°C`,
              'Delta',
              'Vendor vs PK',
              'PK vs Ref',
              'Vendor vs Ref',
            ],
            vnd.perVial.map((row) => ({
              flag: Number.isFinite(row.pctDiff) && Math.abs(row.pctDiff) > 10 ? 'warn' : null,
              cells: [
                row.vial,
                fmt(row.phantomkitValue ?? row.phantomkitMean, vcDigits),
                fmt(row.vendorValue ?? row.vendorMean, vcDigits),
                fmt(row.reference, vcDigits),
                fmt(row.delta, comp.metric === 'ADC' ? 4 : 2),
                fmtPct(row.pctDiff),
                fmtPct(row.pkRefPctDiff),
                fmtPct(row.vendorRefPctDiff),
              ],
            })),
          ),
        );
      }
    }

    vcSection.append(vcBody);
    container.append(vcSection);
  }

  renderMultiSessionSection(container, multiState, callbacks, reportInput);
  container.scrollTop = prevScrollTop;
}

/**
 * Render non-interactive HTML sections (SVGs + tables) for embedding in the static qa_report.html snapshot.
 */
export function buildReportSectionsHtml(state) {
  const scratch = document.createElement('div');
  renderPhantomReport(scratch, state, { multiSessionState: { sessions: [] } });
  scratch.querySelectorAll('.nd-report-controls, #longitudinalSection').forEach((node) => node.remove());
  return `<section>${scratch.innerHTML}</section>`;
}
