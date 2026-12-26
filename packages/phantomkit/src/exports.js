/**
 * CSV, provenance-complete JSON, and static offline HTML snapshot builders
 * for PhantomKit QA outputs.
 */
import { UPSTREAM_COMMIT, UPSTREAM_REPO } from './phantoms.js';
import { getCalibrationMetadata } from './calibration.js';

const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

function csvCell(value) {
  if (value == null || (typeof value === 'number' && !Number.isFinite(value))) {
    return '';
  }
  if (typeof value === 'number') {
    return String(value);
  }
  let str = String(value);
  // Neutralize spreadsheet formula interpretation for untrusted text cells while preserving numbers.
  if (FORMULA_TRIGGER.test(str)) {
    str = `'${str}`;
  }
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildVialStatsCsv(seriesStatsList) {
  const header = [
    'series',
    'role',
    'param_ms',
    'volume_index',
    'vial',
    'formulation',
    'count',
    'mean',
    'std',
    'median',
    'min',
    'max',
    'p25',
    'p75',
    'mean_mad',
    'median_mad',
    'snr',
  ];
  const lines = [header.join(',')];
  for (const series of seriesStatsList) {
    for (const row of series.rows) {
      lines.push(
        [
          series.name,
          series.role,
          series.paramMs ?? '',
          series.volumeIndex ?? 0,
          row.vial,
          row.formulation ?? '',
          row.count,
          row.mean,
          row.std,
          row.median,
          row.min,
          row.max,
          row.p25,
          row.p75,
          row.mean_mad,
          row.median_mad,
          row.snr,
        ]
          .map(csvCell)
          .join(','),
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

export function buildRelaxometryCsv(fits, metric, referenceByVial = null) {
  const valCol = metric === 'T1' ? 'T1_ms' : 'T2_ms';
  const seCol = metric === 'T1' ? 'T1_se_ms' : 'T2_se_ms';
  const header = ['vial', 'status', 'S0', valCol, seCol, 'R2', `ref_${valCol}`, 'pct_error'];
  const lines = [header.join(',')];
  for (const fit of fits) {
    const val = fit[valCol];
    const ref = referenceByVial?.[fit.vial] ?? null;
    const pctError = Number.isFinite(val) && Number.isFinite(ref) && ref !== 0 ? ((val - ref) / ref) * 100 : null;
    lines.push([fit.vial, fit.status, fit.S0, val, fit[seCol], fit.R2, ref, pctError].map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function buildTemperatureCsv(estimates) {
  const header = [
    'vial',
    'formulation',
    'status',
    'measured_adc_1e3_mm2_s',
    'temperature_C',
    'temp_unc_C',
    'fit_residual',
    'poly_degree',
  ];
  const lines = [header.join(',')];
  for (const est of estimates) {
    lines.push(
      [est.vial, est.formulation, est.status, est.measured, est.temperature, est.temp_unc, est.fit_residual, est.poly_degree]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

export function buildSnrCnrCsv(snrCnr = null, diffSnr = null, rawSnrCnr = null, rawDiffSnr = null) {
  const lines = ['type,contrast_or_pair,vial_or_pair,value,rayleigh_factor'];
  const appendSnrCnr = (pack, snrType, cnrType) => {
    if (!pack) return;
    for (let c = 0; c < pack.contrasts.length; c += 1) {
      const contrast = pack.contrasts[c];
      for (let v = 0; v < pack.vials.length; v += 1) {
        lines.push([snrType, contrast, pack.vials[v], pack.snr[c]?.[v], pack.rayleighFactor].map(csvCell).join(','));
      }
      for (const [v1, sub] of Object.entries(pack.cnr || {})) {
        for (const [v2, arr] of Object.entries(sub)) {
          lines.push([cnrType, contrast, `${v1} vs ${v2}`, arr[c], 1].map(csvCell).join(','));
        }
      }
    }
  };
  const appendDiff = (pack, diffType) => {
    if (!pack) return;
    for (const [pairKey, vals] of Object.entries(pack.pairs || {})) {
      for (let v = 0; v < pack.vials.length; v += 1) {
        lines.push([diffType, `b0_${pairKey}`, pack.vials[v], vals[v], 1].map(csvCell).join(','));
      }
    }
  };
  appendSnrCnr(snrCnr, 'SNR', 'CNR');
  appendSnrCnr(rawSnrCnr, 'SNR_raw', 'CNR_raw');
  appendDiff(diffSnr, 'b0_diff_SNR');
  appendDiff(rawDiffSnr, 'b0_diff_SNR_raw');
  return `${lines.join('\n')}\n`;
}

export function buildVendorCompareCsv(vendorComparisons = []) {
  const header = [
    'metric',
    'measure',
    'units',
    'vendor_series',
    'vendor_detected_unit',
    'vial',
    'phantomkit_value',
    'vendor_value',
    'reference',
    'delta',
    'pct_diff',
    'pk_ref_pct_diff',
    'vendor_ref_pct_diff',
  ];
  const lines = [header.join(',')];
  for (const comp of vendorComparisons || []) {
    if (!comp?.vendors?.length) continue;
    for (const vnd of comp.vendors) {
      for (const row of vnd.perVial) {
        lines.push(
          [
            comp.metric,
            comp.measure || 'mean',
            comp.units,
            vnd.label,
            vnd.detectedUnit,
            row.vial,
            row.phantomkitValue ?? row.phantomkitMean,
            row.vendorValue ?? row.vendorMean,
            row.reference,
            row.delta,
            row.pctDiff,
            row.pkRefPctDiff,
            row.vendorRefPctDiff,
          ]
            .map(csvCell)
            .join(','),
        );
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

export function buildLongitudinalCsv(trend) {
  if (!trend?.vials?.length) {
    return 'metric,vial,n_sessions,n_dated,baseline,latest,pct_change,slope_per_month,cv_pct,reference\n';
  }
  const lines = ['metric,vial,n_sessions,n_dated,baseline,latest,pct_change,slope_per_month,cv_pct,reference'];
  for (const vial of trend.vials) {
    const d = trend.driftByVial[vial];
    if (!d) continue;
    lines.push(
      [trend.metric, d.vial, d.n, d.nDated ?? 0, d.baseline, d.latest, d.pctChange, d.slopePerMonth, d.cvPct, d.reference]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

export function buildQaReportJson({
  phantom,
  appVersion,
  analyticsEngine,
  registrationMode,
  registrationPreset,
  petMaskThreshold = null,
  rayleighCorrection = false,
  scanDate = null,
  referenceSeries = null,
  referenceTemperatureC,
  seriesPlan,
  seriesStats,
  analytics,
  dwiSummary = null,
  dwiPreprocessing = null,
  snrCnr = null,
  rawSnrCnr = null,
  diffSnr = null,
  rawDiffSnr = null,
  vendorComparisons = [],
  templateSimilarity = null,
  warnings = [],
}) {
  return JSON.stringify(
    {
      schemaVersion: 2,
      tool: 'phantomkit-webapp',
      appVersion,
      upstream: {
        repository: UPSTREAM_REPO,
        commit: UPSTREAM_COMMIT,
        calibration: getCalibrationMetadata(),
      },
      execution: {
        timestamp: new Date().toISOString(),
        scanDate: scanDate || null,
        registrationMode,
        registrationPreset,
        petMaskThreshold: phantom === 'PET' ? petMaskThreshold : null,
        rayleighCorrection: Boolean(rayleighCorrection),
        referenceSeries: referenceSeries || seriesPlan?.reference?.name || null,
        analyticsEngine,
        referenceTemperatureC,
        detectedAdcUnit: analytics?.temperature?.detectedUnit || null,
        dwiPreprocessing,
        templateSimilarity,
      },
      phantom,
      warnings,
      series: seriesPlan.items.map((item) => ({
        name: item.name,
        relativePath: item.relativePath,
        role: item.role,
        isReference: Boolean(item.isReference),
        paramMs: item.paramMs,
        paramTimesMs: item.paramTimesMs || null,
        paramSource: item.paramSource,
        dims: item.dims,
        pixdim: item.pixdim,
      })),
      dwiSummary,
      dwiPreprocessing,
      snrCnr,
      rawSnrCnr,
      diffSnr,
      rawDiffSnr,
      vendorComparisons,
      vialStats: seriesStats,
      analytics,
    },
    null,
    2,
  );
}

export const OFFLINE_EXPLORER_SCRIPT = `
(function () {
  var el = document.getElementById('phantomkit-data');
  if (!el) return;
  var payload;
  try { payload = JSON.parse(el.textContent || '{}'); } catch (_) { return; }
  var stats = (payload.report && payload.report.vialStats) || [];
  if (!stats.length) {
    var sec = document.getElementById('pk-interactive-explorer');
    if (sec) sec.hidden = true;
    return;
  }
  var isPet = payload.phantom === 'PET';
  var seriesSel = document.getElementById('pk-off-series');
  var measureSel = document.getElementById('pk-off-measure');
  var errSel = document.getElementById('pk-off-err');
  var tableHost = document.getElementById('pk-off-table');

  stats.forEach(function (s, idx) {
    var opt = document.createElement('option');
    opt.value = String(idx);
    opt.textContent = s.name + (s.totalVolumes > 1 ? ' [vol ' + s.volumeIndex + ']' : '') + ' (' + s.role + ')';
    seriesSel.appendChild(opt);
  });
  (isPet ? ['mean', 'median', 'max'] : ['mean', 'median']).forEach(function (m) {
    var opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m.charAt(0).toUpperCase() + m.slice(1);
    measureSel.appendChild(opt);
  });

  function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }

  function bounds(row, measure, errMode) {
    var center = measure === 'median' ? row.median : measure === 'max' ? row.max : row.mean;
    if (!isNum(center) || measure === 'max' || errMode === 'none') return { y: center, lo: null, hi: null };
    var sd = isNum(row.std) ? row.std : null;
    var n = isNum(row.count) && row.count > 0 ? row.count : null;
    if (errMode === 'sd') return sd !== null ? { y: center, lo: center - sd, hi: center + sd } : { y: center, lo: null, hi: null };
    if (errMode === 'se') {
      if (sd === null || n === null) return { y: center, lo: null, hi: null };
      var se = sd / Math.sqrt(n);
      return { y: center, lo: center - se, hi: center + se };
    }
    if (errMode === '2se') {
      if (sd === null || n === null) return { y: center, lo: null, hi: null };
      var se2 = (2 * sd) / Math.sqrt(n);
      return { y: center, lo: center - se2, hi: center + se2 };
    }
    if (errMode === 'mad') {
      var mad = measure === 'median' ? (isNum(row.median_mad) ? row.median_mad : null) : (isNum(row.mean_mad) ? row.mean_mad : null);
      return mad !== null ? { y: center, lo: center - mad, hi: center + mad } : { y: center, lo: null, hi: null };
    }
    if (errMode === 'iqr') return isNum(row.p25) && isNum(row.p75) ? { y: center, lo: row.p25, hi: row.p75 } : { y: center, lo: null, hi: null };
    if (errMode === 'minmax') return isNum(row.min) && isNum(row.max) ? { y: center, lo: row.min, hi: row.max } : { y: center, lo: null, hi: null };
    return { y: center, lo: null, hi: null };
  }

  function fmt(v, digits) { return isNum(v) ? v.toFixed(digits) : '—'; }

  function render() {
    var s = stats[Number(seriesSel.value)] || stats[0];
    var m = measureSel.value || 'mean';
    var e = errSel.value || 'sd';
    var isAdc = s.role === 'adc' || s.role === 'vendor_adc';
    var isFa = s.role === 'fa';
    var digits = isAdc ? 5 : isFa ? 4 : 3;
    var valHeader = m.toUpperCase() + (isAdc ? ' (raw map units)' : isFa ? ' (FA)' : '');
    var tbl = document.createElement('table');
    var thead = document.createElement('thead');
    var htr = document.createElement('tr');
    ['Vial', 'Formulation', 'Voxels', valHeader, 'Interval (' + e + ')', 'SNR'].forEach(function (h) {
      var th = document.createElement('th');
      th.textContent = h;
      htr.appendChild(th);
    });
    thead.appendChild(htr);
    tbl.appendChild(thead);
    var tbody = document.createElement('tbody');
    (s.rows || []).filter(function (r) { return r.count > 0; }).forEach(function (row) {
      var b = bounds(row, m, e);
      var interval = isNum(b.lo) && isNum(b.hi) ? '[' + fmt(b.lo, digits) + ', ' + fmt(b.hi, digits) + ']' : '—';
      var tr = document.createElement('tr');
      [row.vial, row.formulation || '—', String(row.count), fmt(b.y, digits), interval, fmt(row.snr, 2)].forEach(function (cell) {
        var td = document.createElement('td');
        td.textContent = cell;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    tableHost.replaceChildren(tbl);
  }

  seriesSel.addEventListener('change', render);
  measureSel.addEventListener('change', render);
  errSel.addEventListener('change', render);
  render();
})();
`;

// SHA-256 CSP hash of OFFLINE_EXPLORER_SCRIPT (verified in packages/phantomkit/test/phantomkit.test.js).
export const OFFLINE_EXPLORER_SCRIPT_SHA256 = '7Cfa7KDGBZoHGS7AwulJpRGS0AGP4KarcGitIxoa6Mc=';

/**
 * Build a self-contained interactive offline HTML QA report embedding the rendered SVG charts,
 * summary tables, zero-dependency interactive Measure/Error-bar/Series explorer (with strict CSP),
 * and a <script id="phantomkit-data" type="application/json"> block that round-trips back into
 * Neurodesk PhantomKit multi-session and longitudinal loaders.
 *
 * Caller contract: trustedSectionsHtml must come from trusted DOM serialization
 * (e.g. buildReportSectionsHtml), never raw user markup.
 */
export function buildStandaloneHtmlReport({ reportJson, title = 'PhantomKit QA Report', trustedSectionsHtml = '' }) {
  const reportObj = typeof reportJson === 'string' ? JSON.parse(reportJson) : reportJson;
  const embeddedPayload = JSON.stringify({
    type: 'phantomkit_qa_report',
    phantom: reportObj?.phantom || null,
    scan_date: reportObj?.execution?.scanDate || null,
    session_name: reportObj?.execution?.referenceSeries || 'PhantomKit Session',
    report: reportObj,
  }).replace(/</g, '\\u003c');

  // Offline HTML report cannot load Neurodesk's hosted stylesheet, so it declares
  // self-contained fallback custom properties matching the Neurodesk light/dark palette.
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${OFFLINE_EXPLORER_SCRIPT_SHA256}';" />
<title>${escapeHtml(title)}</title>
<style>
  :root {
    color-scheme: dark light;
    --bg: Canvas;
    --surface: Canvas;
    --border: GrayText;
    --text: CanvasText;
    --muted: GrayText;
    --accent: AccentColor;
    --warn: MarkText;
  }
  body { margin: 0; padding: 24px; font: 14px/1.5 Inter, system-ui, sans-serif; background: var(--bg); color: var(--text); }
  main { max-width: 1080px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
  h1 { margin: 0; font-size: 20px; }
  section { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 16px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { padding: 6px 8px; border-bottom: 1px solid var(--border); text-align: left; }
  th { color: var(--muted); font-weight: 600; }
  .pk-offline-controls { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; margin-bottom: 12px; }
  .pk-offline-controls label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
  .pk-offline-controls select { padding: 4px 8px; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); color: var(--text); font: inherit; }
  .pk-chart { width: 100%; height: auto; display: block; }
  .pk-grid { stroke: var(--border); stroke-opacity: 0.35; stroke-width: 1; }
  .pk-axis { stroke: var(--muted); stroke-width: 1.2; }
  .pk-tick, .pk-axis-label, .pk-title { fill: var(--muted); font-size: 10px; }
  .pk-bar { fill: var(--accent); opacity: 0.78; }
  .pk-curve { fill: none; stroke: var(--accent); stroke-width: 2; }
  .pk-ci { fill: var(--accent); opacity: 0.16; }
  .pk-point { fill: var(--text); }
  .pk-err { stroke: var(--text); stroke-width: 1.2; }
  .pk-ref-marker { fill: none; stroke: var(--text); stroke-width: 2; }
  .pk-curve-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 10px; }
</style>
</head>
<body>
<main>
  <header>
    <h1>${escapeHtml(title)}</h1>
    <p>Phantom: ${escapeHtml(reportObj?.phantom || 'Unknown')} · Scan date: ${escapeHtml(reportObj?.execution?.scanDate || 'Unspecified')} · Engine: ${escapeHtml(reportObj?.execution?.analyticsEngine || 'js')} · Generated: ${escapeHtml(reportObj?.execution?.timestamp || '')}</p>
  </header>
  <section id="pk-interactive-explorer">
    <h2>Interactive vial explorer (offline)</h2>
    <div class="pk-offline-controls">
      <label>Series <select id="pk-off-series"></select></label>
      <label>Measure <select id="pk-off-measure"></select></label>
      <label>Error bars <select id="pk-off-err">
        <option value="sd">±SD</option>
        <option value="se">±SE</option>
        <option value="2se">±2 SE</option>
        <option value="mad">±MAD</option>
        <option value="iqr">IQR (P25–P75)</option>
        <option value="minmax">Min–Max</option>
        <option value="none">None</option>
      </select></label>
    </div>
    <div id="pk-off-table"></div>
  </section>
  ${trustedSectionsHtml}
</main>
<script id="phantomkit-data" type="application/json">${embeddedPayload}</script>
<script>${OFFLINE_EXPLORER_SCRIPT}</script>
</body>
</html>
`;
}
