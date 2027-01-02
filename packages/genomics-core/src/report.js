/** Shared DOM helpers for genomics report sections inside .nd-viewer-report. */

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const ALLELE_SEQUENCE_RE = /^[ACGTNacgtn*-]+$/;

export function truncateAllele(value, maxLen = 28) {
  const str = String(value ?? '');
  if (str.length <= maxLen) return str;
  const unit = ALLELE_SEQUENCE_RE.test(str) ? 'bp' : 'chars';
  return {
    text: `${str.slice(0, maxLen)}… (${str.length.toLocaleString()} ${unit})`,
    title: str,
  };
}

export function renderStatCards(items) {
  return `<div class="nd-stat-grid">${items.map(({ label, value }) => (
    `<div class="nd-stat-card"><span class="nd-stat-label">${escapeHtml(label)}</span><span class="nd-stat-value">${escapeHtml(value)}</span></div>`
  )).join('')}</div>`;
}

export function renderDataTable(headers, rows, { numericColumns = new Set(), rowFlags = [], wrapWords = true } = {}) {
  const tableClass = wrapWords === false ? 'nd-data-table' : 'nd-data-table nd-wrap-words';
  const thead = headers.map((h, i) => (
    `<th${numericColumns.has(i) ? ' class="nd-table-right"' : ''}>${escapeHtml(h)}</th>`
  )).join('');
  const tbody = rows.map((row, rIdx) => {
    const flag = rowFlags[rIdx] ? ` data-flag="${escapeHtml(rowFlags[rIdx])}"` : '';
    const cells = row.map((cell, cIdx) => {
      const cls = numericColumns.has(cIdx) ? ' class="nd-numeric"' : '';
      if (cell && typeof cell === 'object' && 'text' in cell) {
        const titleAttr = cell.title ? ` title="${escapeHtml(cell.title)}"` : '';
        return `<td${cls}${titleAttr}>${escapeHtml(cell.text)}</td>`;
      }
      return `<td${cls}>${escapeHtml(cell)}</td>`;
    }).join('');
    return `<tr${flag}>${cells}</tr>`;
  }).join('');
  return `<div class="nd-table-scroll"><table class="${tableClass}"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`;
}

export function formatStatusWithNotice(baseMessage, warnings) {
  if (Array.isArray(warnings) && warnings.length > 0 && warnings[0]) {
    return `${baseMessage} · Notice: ${warnings[0]}`;
  }
  return baseMessage;
}

export function renderWarningsHtml(warnings) {
  if (!Array.isArray(warnings) || !warnings.length) return '';
  return warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join('');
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
