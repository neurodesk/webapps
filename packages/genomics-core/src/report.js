/** Shared DOM helpers for genomics report sections inside .nd-viewer-report. */

export {
  buildProvenanceReport,
  escapeHtml,
  formatStatusWithNotice,
  renderDataTable,
  renderStatCards,
  renderWarningsHtml,
} from '@neurodesk/webapp-components/report';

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
