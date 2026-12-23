/** Shared DOM helpers for genomics report sections inside .nd-viewer-report. */

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderStatCards(items) {
  return `<div class="nd-stat-grid">${items.map(({ label, value }) => (
    `<div class="nd-stat-card"><span class="nd-stat-label">${escapeHtml(label)}</span><span class="nd-stat-value">${escapeHtml(value)}</span></div>`
  )).join('')}</div>`;
}

export function renderDataTable(headers, rows, { numericColumns = new Set(), rowFlags = [] } = {}) {
  const thead = headers.map((h, i) => (
    `<th${numericColumns.has(i) ? ' class="nd-table-right"' : ''}>${escapeHtml(h)}</th>`
  )).join('');
  const tbody = rows.map((row, rIdx) => {
    const flag = rowFlags[rIdx] ? ` data-flag="${escapeHtml(rowFlags[rIdx])}"` : '';
    const cells = row.map((cell, cIdx) => (
      `<td${numericColumns.has(cIdx) ? ' class="nd-numeric"' : ''}>${escapeHtml(cell)}</td>`
    )).join('');
    return `<tr${flag}>${cells}</tr>`;
  }).join('');
  return `<div class="nd-table-scroll"><table class="nd-data-table nd-wrap-words"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`;
}

export function buildProvenanceReport({ app, version, inputName, parameters = {}, summary = {}, note = 'For research use only; not validated for clinical diagnosis.' }) {
  return {
    schemaVersion: 1,
    app,
    version,
    generatedAt: new Date().toISOString(),
    inputName,
    parameters,
    summary,
    note,
  };
}
