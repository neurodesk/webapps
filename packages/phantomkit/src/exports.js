/**
 * CSV and provenance-complete JSON report builders for PhantomKit QA outputs.
 */
import { UPSTREAM_COMMIT, UPSTREAM_REPO } from './phantoms.js';
import { getCalibrationMetadata } from './calibration.js';

function csvCell(value) {
  if (value == null || (typeof value === 'number' && !Number.isFinite(value))) {
    return '';
  }
  const str = String(value);
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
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
    lines.push(
      [fit.vial, fit.status, fit.S0, val, fit[seCol], fit.R2, ref, pctError]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

export function buildTemperatureCsv(estimates) {
  const header = ['vial', 'formulation', 'status', 'measured_adc_1e3_mm2_s', 'temperature_C', 'temp_unc_C', 'fit_residual', 'poly_degree'];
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

export function buildQaReportJson({
  phantom,
  appVersion,
  analyticsEngine,
  registrationMode,
  registrationPreset,
  petMaskThreshold = null,
  referenceSeries = null,
  referenceTemperatureC,
  seriesPlan,
  seriesStats,
  analytics,
  warnings = [],
}) {
  return JSON.stringify(
    {
      schemaVersion: 1,
      tool: 'phantomkit-webapp',
      appVersion,
      upstream: {
        repository: UPSTREAM_REPO,
        commit: UPSTREAM_COMMIT,
        calibration: getCalibrationMetadata(),
      },
      execution: {
        timestamp: new Date().toISOString(),
        registrationMode,
        registrationPreset,
        petMaskThreshold: phantom === 'PET' ? petMaskThreshold : null,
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
      vialStats: seriesStats,
      analytics,
    },
    null,
    2,
  );
}
