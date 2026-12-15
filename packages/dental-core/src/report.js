// Unified CSV and JSON provenance export helpers for dental imaging webapps.

export const DENTAL_DISCLAIMER =
  'Research and educational tool only; not a medical device or clinical diagnosis.';

export function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildCsv(headers, rows) {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    const cells = Array.isArray(row) ? row : headers.map((h) => row[h]);
    lines.push(cells.map(escapeCsvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function buildMetricsCsv(measures, { decimals = 3 } = {}) {
  const headers = ['id', 'label', 'group', 'value', 'unit', 'value_px', 'norm', 'sd', 'z_score', 'status', 'citation'];
  const rows = measures.map((m) => [
    m.id,
    m.label,
    m.group || '',
    Number.isFinite(m.value) ? Number(m.value.toFixed(decimals)) : '',
    m.unit || '',
    Number.isFinite(m.valuePx) ? Number(m.valuePx.toFixed(2)) : '',
    m.norm !== null && m.norm !== undefined ? m.norm : '',
    m.sd !== null && m.sd !== undefined ? m.sd : '',
    Number.isFinite(m.zScore) ? Number(m.zScore.toFixed(2)) : '',
    m.status || '',
    m.citation || '',
  ]);
  return buildCsv(headers, rows);
}

export function buildProvenanceReport({
  app,
  version,
  inputName,
  inputs,
  imageWidth,
  imageHeight,
  calibration,
  notation = 'fdi',
  parameters = {},
  landmarks = {},
  results = {},
  warnings = [],
}) {
  return {
    schema: 'neurodesk-dental-report-v1',
    app,
    version,
    disclaimer: DENTAL_DISCLAIMER,
    ...(inputs && { inputs }),
    input: {
      name: inputName || '',
      width: imageWidth,
      height: imageHeight,
    },
    notation,
    calibration: calibration || { kind: 'none', pixelsPerMm: null },
    parameters,
    landmarks,
    results,
    warnings,
  };
}

export function baseStem(filename = 'dental-image') {
  return String(filename)
    .replace(/^.*[/\\]/, '')
    .replace(/\.(nii\.gz|[^.]+)$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_') || 'dental-image';
}
