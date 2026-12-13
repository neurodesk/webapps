import { serializeDelimited } from '@neurodesk/genomics-core/tables';
import { preview, readTable } from './table.js';

// Parsing and computation take place in short-lived workers. Never post the
// complete input or hundreds of thousands of DOM rows back to the main thread.
export function serveAnalysis(analyze) {
  self.onmessage = async ({ data: { file, parameters } }) => {
    try {
      const table = await readTable(file);
      if (!parameters) {
        self.postMessage({ type: 'done', result: { ...preview(table), columns: table.columns } });
        return;
      }
      self.postMessage({ type: 'progress', fraction: 0.35 });
      const { stats, details, plot, note, headers, rows } = analyze(table, parameters);
      self.postMessage({ type: 'progress', fraction: 0.8 });
      const csv = new Blob([serializeDelimited(headers, rows)], { type: 'text/csv' });
      self.postMessage({ type: 'done', result: {
        ...preview({ headers, rows }), stats, details, plot, note, csv,
      } });
    } catch (error) {
      self.postMessage({ type: 'error', message: error.message });
    }
  };
}
