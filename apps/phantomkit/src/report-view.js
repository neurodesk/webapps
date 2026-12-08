/**
 * Renders the PhantomKit QA report inside the shared .nd-viewer-report panel.
 */
import {
  autoconvertAdc,
  detectAdcUnit,
  loadCalibrationReference,
  renderRelaxometryCurveSvg,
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

function makeCard(label, value) {
  return el('div', { class: 'pk-stat-card' }, [
    el('span', { class: 'pk-stat-label', text: label }),
    el('span', { class: 'pk-stat-value', text: value }),
  ]);
}

function renderDataTable(headers, rows) {
  const thead = el('thead', {}, [
    el('tr', {}, headers.map((h) => el('th', { text: h }))),
  ]);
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
  return el('div', { class: 'nd-table-scroll' }, [
    el('table', { class: 'nd-data-table' }, [thead, tbody]),
  ]);
}

function appendSvg(container, svgMarkup) {
  if (!svgMarkup) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = svgMarkup;
  if (wrap.firstElementChild) {
    container.append(wrap.firstElementChild);
  }
}

export function renderPhantomReport(container, state, { onTempChange, onSeriesChange } = {}) {
  container.replaceChildren();
  if (!state || !state.seriesStats?.length) {
    container.append(el('p', { class: 'nd-report-notes', text: 'Run Phantom QA to view per-vial statistics, relaxometry fits, and calibration charts.' }));
    return;
  }

  const { phantom, seriesStats, analytics, referenceTemperatureC, selectedSeriesIdx = 0, warnings = [] } = state;
  const activeStats = seriesStats[selectedSeriesIdx] || seriesStats[0];
  const t1Ref = loadCalibrationReference(phantom, 'T1');
  const t2Ref = loadCalibrationReference(phantom, 'T2');
  const adcRef = loadCalibrationReference(phantom, 'ADC');
  const tempKey = String(referenceTemperatureC || t1Ref?.defaultTemp || adcRef?.defaultTemp || '20');

  // Sticky report controls row
  const controlsRow = el('div', { class: 'nd-report-controls' });

  const seriesSelect = el(
    'select',
    {
      id: 'reportSeriesSelect',
      'aria-label': 'Active contrast series',
      onChange: (event) => onSeriesChange?.(Number(event.target.value)),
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

  const temps = t1Ref?.temperatures || adcRef?.temperatures || [];
  if (temps.length) {
    const tempSelect = el(
      'select',
      {
        id: 'reportTempSelect',
        'aria-label': 'Reference temperature',
        onChange: (event) => onTempChange?.(Number(event.target.value)),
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

  // Warnings
  if (warnings.length) {
    for (const msg of warnings) {
      container.append(el('p', { class: 'nd-message warning', text: msg }));
    }
  }

  // Summary strip
  const measuredVials = activeStats.rows.filter((r) => r.count > 0 && r.vial.toLowerCase() !== 'noise');
  const meanSnrRows = measuredVials.filter((r) => Number.isFinite(r.snr));
  const meanSnr = meanSnrRows.length
    ? meanSnrRows.reduce((acc, r) => acc + r.snr, 0) / meanSnrRows.length
    : NaN;
  const summaryCards = [
    makeCard('Phantom', phantom),
    makeCard('Vials measured', `${measuredVials.length} / ${activeStats.rows.filter((r) => r.vial.toLowerCase() !== 'noise').length}`),
    makeCard('Analytics engine', analytics?.engine || 'js'),
  ];
  if (Number.isFinite(meanSnr)) {
    summaryCards.push(makeCard('Mean vial SNR', fmt(meanSnr, 1)));
  }
  if (analytics?.temperature?.consensus) {
    const c = analytics.temperature.consensus;
    summaryCards.push(makeCard('Est. temperature', `${fmt(c.weightedMeanC, 2)} ± ${fmt(c.uncertaintyC, 2)} °C`));
  }
  container.append(el('div', { class: 'pk-summary-grid' }, summaryCards));

  // T2 Relaxometry section
  if (analytics?.t2Fits?.length) {
    const refVals = t2Ref?.valuesByTemp?.[tempKey] || null;
    container.append(el('p', { class: 'nd-report-notes', text: `T2 spin-echo mono-exponential fits (${analytics.t2Fits.filter((f) => f.status === 'ok').length} vials, ref ${tempKey} °C).` }));
    appendSvg(
      container,
      renderVialComparisonSvg({
        rows: analytics.t2Fits.filter((f) => f.status === 'ok').map((f) => ({ vial: f.vial, value: f.T2_ms, std: f.T2_se_ms })),
        referenceByVial: refVals,
        yLabel: 'T2 (ms)',
        title: 'Fitted T2 vs reference',
      }),
    );
    const grid = el('div', { class: 'pk-curve-grid' });
    for (const fit of analytics.t2Fits.filter((f) => f.status === 'ok')) {
      appendSvg(grid, renderRelaxometryCurveSvg(fit, { metric: 'T2', xLabel: 'TE (ms)', referenceValue: refVals?.[fit.vial] }));
    }
    container.append(grid);
    container.append(
      renderDataTable(
        ['Vial', 'Status', 'T2 (ms)', 'SE (ms)', 'R²', `Ref ${tempKey}°C`, '% Error'],
        analytics.t2Fits.map((fit) => {
          const ref = refVals?.[fit.vial];
          const pct = Number.isFinite(fit.T2_ms) && Number.isFinite(ref) && ref !== 0 ? ((fit.T2_ms - ref) / ref) * 100 : NaN;
          return {
            flag: fit.status !== 'ok' || (Number.isFinite(pct) && Math.abs(pct) > 10) ? 'warn' : null,
            cells: [fit.vial, fit.status, fmt(fit.T2_ms, 2), fmt(fit.T2_se_ms, 2), fmt(fit.R2, 4), fmt(ref, 1), Number.isFinite(pct) ? `${pct >= 0 ? '+' : ''}${fmt(pct, 1)}%` : '—'],
          };
        }),
      ),
    );
  }

  // T1 Relaxometry section
  if (analytics?.t1Fits?.length) {
    const refVals = t1Ref?.valuesByTemp?.[tempKey] || null;
    container.append(el('p', { class: 'nd-report-notes', text: `T1 inversion-recovery magnitude fits (${analytics.t1Fits.filter((f) => f.status === 'ok').length} vials, ref ${tempKey} °C).` }));
    appendSvg(
      container,
      renderVialComparisonSvg({
        rows: analytics.t1Fits.filter((f) => f.status === 'ok').map((f) => ({ vial: f.vial, value: f.T1_ms, std: f.T1_se_ms })),
        referenceByVial: refVals,
        yLabel: 'T1 (ms)',
        title: 'Fitted T1 vs reference',
      }),
    );
    const grid = el('div', { class: 'pk-curve-grid' });
    for (const fit of analytics.t1Fits.filter((f) => f.status === 'ok')) {
      appendSvg(grid, renderRelaxometryCurveSvg(fit, { metric: 'T1', xLabel: 'TI (ms)', referenceValue: refVals?.[fit.vial] }));
    }
    container.append(grid);
    container.append(
      renderDataTable(
        ['Vial', 'Status', 'T1 (ms)', 'SE (ms)', 'R²', `Ref ${tempKey}°C`, '% Error'],
        analytics.t1Fits.map((fit) => {
          const ref = refVals?.[fit.vial];
          const pct = Number.isFinite(fit.T1_ms) && Number.isFinite(ref) && ref !== 0 ? ((fit.T1_ms - ref) / ref) * 100 : NaN;
          return {
            flag: fit.status !== 'ok' || (Number.isFinite(pct) && Math.abs(pct) > 10) ? 'warn' : null,
            cells: [fit.vial, fit.status, fmt(fit.T1_ms, 1), fmt(fit.T1_se_ms, 1), fmt(fit.R2, 4), fmt(ref, 1), Number.isFinite(pct) ? `${pct >= 0 ? '+' : ''}${fmt(pct, 1)}%` : '—'],
          };
        }),
      ),
    );
  }

  // ADC Temperature calibration section
  if (analytics?.temperature?.estimates?.length) {
    const estimates = analytics.temperature.estimates;
    const unitLabel = analytics.temperature.detectedUnit ? ` · detected input unit: ${analytics.temperature.detectedUnit}` : '';
    container.append(el('p', { class: 'nd-report-notes', text: `ADC temperature calibration (PVP polynomial inversion with Monte Carlo uncertainty${unitLabel}).` }));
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

  // Active series per-vial ROI statistics chart & table
  const isAdc = activeStats.role === 'adc';
  const refForActive = isAdc ? adcRef?.valuesByTemp?.[tempKey] || null : null;
  const adcUnitInfo = isAdc
    ? { scaleTo1e3: analytics?.temperature?.scaleTo1e3 ?? detectAdcUnit(activeStats.rows.map((r) => r.mean)).scaleTo1e3 }
    : null;
  const chartRows = activeStats.rows
    .filter((r) => r.count > 0 && r.vial.toLowerCase() !== 'noise')
    .map((r) => ({
      vial: r.vial,
      value: isAdc ? autoconvertAdc(r.mean, adcUnitInfo.scaleTo1e3) : r.mean,
      std: isAdc && Number.isFinite(r.std) ? r.std * adcUnitInfo.scaleTo1e3 : r.std,
    }));
  container.append(el('p', { class: 'nd-report-notes', text: `Per-vial ROI statistics for ${activeStats.name}.` }));
  appendSvg(
    container,
    renderVialComparisonSvg({
      rows: chartRows,
      referenceByVial: refForActive,
      yLabel: isAdc ? 'ADC (×10⁻³ mm²/s)' : 'Mean intensity',
      title: `Per-vial signal for ${activeStats.name}`,
    }),
  );
  container.append(
    renderDataTable(
      ['Vial', 'Formulation', 'Voxels', 'Mean', 'SD', 'Median', 'IQR (P25–P75)', 'MAD', 'SNR'],
      activeStats.rows.map((r) => ({
        flag: r.count === 0 ? 'warn' : null,
        cells: [
          r.vial,
          r.formulation || '—',
          String(r.count),
          fmt(r.mean, isAdc ? 5 : 2),
          fmt(r.std, isAdc ? 5 : 2),
          fmt(r.median, isAdc ? 5 : 2),
          Number.isFinite(r.p25) && Number.isFinite(r.p75) ? `${fmt(r.p25, 2)}–${fmt(r.p75, 2)}` : '—',
          fmt(r.median_mad, 2),
          fmt(r.snr, 1),
        ],
      })),
    ),
  );
}
