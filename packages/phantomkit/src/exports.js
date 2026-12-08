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

export function buildSnrCnrCsv(snrCnr = null, diffSnr = null) {
  const lines = ['type,contrast_or_pair,vial_or_pair,value,rayleigh_factor'];
  if (snrCnr) {
    for (let c = 0; c < snrCnr.contrasts.length; c += 1) {
      const contrast = snrCnr.contrasts[c];
      for (let v = 0; v < snrCnr.vials.length; v += 1) {
        lines.push(['SNR', contrast, snrCnr.vials[v], snrCnr.snr[c]?.[v], snrCnr.rayleighFactor].map(csvCell).join(','));
      }
      for (const [v1, sub] of Object.entries(snrCnr.cnr || {})) {
        for (const [v2, arr] of Object.entries(sub)) {
          lines.push(['CNR', contrast, `${v1} vs ${v2}`, arr[c], 1].map(csvCell).join(','));
        }
      }
    }
  }
  if (diffSnr) {
    for (const [pairKey, vals] of Object.entries(diffSnr.pairs || {})) {
      for (let v = 0; v < diffSnr.vials.length; v += 1) {
        lines.push(['b0_diff_SNR', `b0_${pairKey}`, diffSnr.vials[v], vals[v], 1].map(csvCell).join(','));
      }
    }
  }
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
  snrCnr = null,
  diffSnr = null,
  vendorComparisons = [],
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
      },
      phantom,
      warnings,
      series: seriesPlan.items.map((item) => ({
        name: item.name,
        relativePath: item.relativePath,
        role: item.role,
        isReference: Boolean(item.isReference),
        paramMs: item.paramMs,
        paramSource: item.paramSource,
        dims: item.dims,
        pixdim: item.pixdim,
      })),
      dwiSummary,
      snrCnr,
      diffSnr,
      vendorComparisons,
      vialStats: seriesStats,
      analytics,
    },
    null,
    2,
  );
}

/**
 * Build a self-contained static offline HTML QA snapshot embedding the rendered SVG charts,
 * summary tables, and a <script id="phantomkit-data" type="application/json"> block
 * (type: "phantomkit_qa_report") that round-trips back into the Neurodesk PhantomKit
 * multi-session and longitudinal report loader.
 *
 * Caller contract: trustedSectionsHtml must come from trusted DOM serialization
 * (e.g. buildReportSectionsHtml), never raw user markup.
 */
export function buildStandaloneHtmlReport({ reportJson, title = 'PhantomKit QA Snapshot', trustedSectionsHtml = '', sectionsHtml = '' }) {
  const reportObj = typeof reportJson === 'string' ? JSON.parse(reportJson) : reportJson;
  const embeddedPayload = JSON.stringify({
    type: 'phantomkit_qa_report',
    phantom: reportObj?.phantom || null,
    scan_date: reportObj?.execution?.scanDate || null,
    session_name: reportObj?.execution?.referenceSeries || 'PhantomKit Session',
    report: reportObj,
  }).replace(/</g, '\\u003c');
  const bodySections = trustedSectionsHtml || sectionsHtml;

  // Offline HTML snapshot cannot load Neurodesk's hosted stylesheet, so it declares
  // self-contained fallback custom properties matching the Neurodesk light/dark palette.
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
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
  ${bodySections}
</main>
<script id="phantomkit-data" type="application/json">${embeddedPayload}</script>
</body>
</html>
`;
}
