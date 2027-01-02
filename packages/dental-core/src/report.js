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

export function formatOpt(value, digits = 2, suffix = '', fallback = '—') {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return fallback;
  }
  return `${Number(value).toFixed(digits)}${suffix}`;
}

export function formatMeasureStatus(status) {
  switch (status) {
    case 'within-1sd':
      return 'Within ±1 SD';
    case 'within-2sd':
      return 'Within ±2 SD';
    case 'above-2sd':
      return 'Above +2 SD';
    case 'below-2sd':
      return 'Below −2 SD';
    case 'uncalibrated-px':
      return 'Uncalibrated (px)';
    case 'missing-landmarks':
      return 'Missing landmarks';
    default:
      return 'Measured';
  }
}

/**
 * Append a provenance row to a measures array when template landmarks remain unreviewed.
 */
export function appendLandmarkReviewMeasure(measures, landmarkReview) {
  if (!landmarkReview?.hasUntouched) return measures;
  return [
    ...measures,
    {
      id: 'landmark_review',
      label: 'Landmark review status',
      group: 'Provenance',
      value: null,
      unit: '',
      valuePx: null,
      norm: null,
      sd: null,
      zScore: null,
      status: landmarkReview.status,
      citation: landmarkReview.warning,
    },
  ];
}

/**
 * Build a design-system `.nd-table-scroll > table.nd-data-table` element.
 * Accepts rows as either `{ cells: string[], flag?: string }` objects or plain cell arrays.
 */
export function makeDentalTable(doc, caption, headers, rows, {
  numeric = [],
  wrapWords = false,
  headerNumeric = false,
} = {}) {
  const wrapper = doc.createElement('div');
  wrapper.className = 'nd-table-scroll';
  const table = doc.createElement('table');
  table.className = wrapWords ? 'nd-data-table nd-wrap-words' : 'nd-data-table';

  if (caption) {
    const cap = doc.createElement('caption');
    cap.textContent = caption;
    table.append(cap);
  }

  const thead = doc.createElement('thead');
  const headRow = doc.createElement('tr');
  headers.forEach((label, index) => {
    const th = doc.createElement('th');
    th.scope = 'col';
    if (headerNumeric && numeric.includes(index)) th.className = 'nd-numeric';
    th.textContent = String(label ?? '');
    headRow.append(th);
  });
  thead.append(headRow);

  const tbody = doc.createElement('tbody');
  for (const row of rows) {
    const cells = Array.isArray(row) ? row : (row?.cells ?? []);
    const flag = Array.isArray(row) ? undefined : row?.flag;
    const tr = doc.createElement('tr');
    if (flag) tr.dataset.flag = flag;
    cells.forEach((text, index) => {
      const td = doc.createElement('td');
      if (numeric.includes(index)) td.className = 'nd-numeric';
      td.textContent = text === null || text === undefined ? '' : String(text);
      tr.append(td);
    });
    tbody.append(tr);
  }

  table.append(thead, tbody);
  wrapper.append(table);
  return wrapper;
}

/**
 * Render a structured dental report into `#report` / `#reportView` using only the
 * shared Neurodesk design-system report classes (`.nd-report-stack`, `.nd-message`,
 * `.nd-report-lead`, `.nd-table-scroll`, `.nd-data-table`, `.nd-report-notes`).
 */
export function renderDentalReport(container, {
  disclaimer = null,
  warnings = [],
  lead = null,
  leadFirst = false,
  banners = [],
  stats = null,
  statsCaption = 'Summary',
  tables = [],
  sections = [],
  notes = null,
} = {}) {
  const doc = container.ownerDocument;
  const stack = doc.createElement('div');
  stack.className = 'nd-report-stack';

  const appendMessage = (text, kind = 'info') => {
    if (!text) return;
    const el = doc.createElement('p');
    el.className = `nd-message ${kind}`;
    el.textContent = text;
    stack.append(el);
  };

  const appendLead = () => {
    if (!lead) return;
    const leadText = Array.isArray(lead) ? lead.filter(Boolean).join(' · ') : lead;
    if (!leadText) return;
    const el = doc.createElement('p');
    el.className = 'nd-report-lead';
    el.textContent = leadText;
    stack.append(el);
  };

  if (leadFirst) {
    appendLead();
    appendMessage(disclaimer, 'warning');
  } else {
    appendMessage(disclaimer, 'warning');
  }

  for (const msg of warnings || []) {
    appendMessage(msg, 'warning');
  }

  if (!leadFirst) {
    appendLead();
  }

  for (const banner of banners || []) {
    if (!banner) continue;
    if (typeof banner === 'string') {
      appendMessage(banner, 'info');
    } else if (banner.text) {
      appendMessage(banner.text, banner.kind || 'info');
    }
  }

  if (Array.isArray(stats) && stats.length > 0) {
    const hasDetail = stats.some((s) => s.detail !== undefined && s.detail !== null && s.detail !== '');
    const headers = hasDetail ? ['Metric', 'Value', 'Notes'] : ['Metric', 'Value'];
    const statRows = stats.map((s) => ({
      cells: hasDetail ? [s.label, s.value, s.detail ?? ''] : [s.label, s.value],
      flag: s.flag,
    }));
    stack.append(makeDentalTable(doc, statsCaption, headers, statRows, { numeric: [1] }));
  }

  for (const spec of tables || []) {
    if (!spec) continue;
    if (typeof spec === 'object' && typeof spec.nodeType === 'number') {
      stack.append(spec);
    } else {
      stack.append(
        makeDentalTable(doc, spec.caption, spec.headers || spec.header || [], spec.rows || [], {
          numeric: spec.numeric || [],
          wrapWords: Boolean(spec.wrapWords),
          headerNumeric: Boolean(spec.headerNumeric),
        }),
      );
    }
  }

  for (const node of sections || []) {
    if (node) stack.append(node);
  }

  const noteList = Array.isArray(notes) ? notes : (notes ? [notes] : []);
  for (const note of noteList) {
    if (!note) continue;
    const el = doc.createElement('p');
    el.className = 'nd-report-notes';
    el.textContent = note;
    stack.append(el);
  }

  container.replaceChildren(stack);
  return stack;
}

export function buildJsonFile(payload, filename) {
  const text = typeof payload === 'string'
    ? payload
    : `${JSON.stringify(payload, null, 2)}\n`;
  return new File([text], filename, { type: 'application/json' });
}

export function buildCsvFile(csvText, filename) {
  return new File([csvText], filename, { type: 'text/csv;charset=utf-8' });
}

export function buildPngFile(pngBytes, filename) {
  return new File([pngBytes ?? new Uint8Array()], filename, { type: 'image/png' });
}

export function buildBinaryFile(bytes, filename, type = 'application/octet-stream') {
  return new File([bytes ?? new Uint8Array()], filename, { type });
}

/**
 * Construct a result-list file map and WebMCP artifacts list from declarative specs.
 */
export function buildDentalOutputs(entries = []) {
  const files = {};
  const artifacts = [];
  for (const entry of entries) {
    if (!entry) continue;
    let file = entry.file;
    if (!file) {
      const kind = entry.kind || 'binary';
      if (kind === 'json') file = buildJsonFile(entry.content, entry.filename);
      else if (kind === 'csv') file = buildCsvFile(entry.content, entry.filename);
      else if (kind === 'png') file = buildPngFile(entry.content, entry.filename);
      else if (kind === 'stl') file = buildBinaryFile(entry.content, entry.filename, 'model/stl');
      else if (kind === 'nifti' || kind === 'gzip') file = buildBinaryFile(entry.content, entry.filename, 'application/gzip');
      else file = buildBinaryFile(entry.content, entry.filename, entry.mimeType || 'application/octet-stream');
    }
    const item = {
      description: entry.description,
      file,
      ...(entry.viewable !== undefined ? { viewable: entry.viewable } : {}),
      ...(entry.handoffFile !== undefined ? { handoffFile: entry.handoffFile } : {}),
    };
    files[entry.role] = item;
    artifacts.push({ role: entry.role, file });
  }
  return { files, artifacts };
}
