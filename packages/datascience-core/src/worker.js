import { csvFiles } from './csv.js';
import { preview, readTable } from './table.js';

// A single worker owns parsing, computation and encoding. The UI only receives
// bounded previews and completed downloads. Terminating the worker cancels all three.
export function serveAnalysis(analyze, read = readTable) {
  self.onmessage = async ({ data: { id, files, parameters, transfer } }) => {
    const reportProgress = (fraction, message) => {
      if (message) {
        self.postMessage({ id, type: 'progress', fraction, message });
      } else {
        self.postMessage({ id, type: 'progress', fraction });
      }
    };
    try {
      const tables = [];
      if (files.length > 1 && files.reduce((size, file) => size + file.size, 0) > 32 * 1024 ** 2) {
        throw new Error('Choose tables up to 32 MiB combined.');
      }
      for (const file of files) {
        const table = await read(file, parameters);
        table.filename = file.name;
        tables.push(table);
      }
      const [table = { headers: [], rows: [], columns: [] }, ...others] = tables;
      if (!parameters) {
        const previews = tables.map(item => preview(item));
        const primary = previews[0] ?? preview(table);
        self.postMessage({
          id,
          type: 'done',
          result: {
            ...primary,
            previews,
            columns: table.columns,
            secondary: others.map(item => item.columns),
            counts: tables.map(item => item.rows.length),
          },
        });
        return;
      }
      reportProgress(0.2);
      const { stats, details, plot, note, headers, rows, converted } = await analyze(table, parameters, others, reportProgress);
      if (rows.length > 1_000_000 || rows.length * headers.length > 5_000_000) {
        throw new Error('Result is too large. Choose fewer rows or columns.');
      }
      for (const row of rows) {
        if (row.some(value => typeof value === 'number' && !Number.isFinite(value))) {
          throw new Error('Non-finite result. Check input ranges and variation.');
        }
      }
      reportProgress(0.85);
      const output = csvFiles(headers, rows, transfer);
      self.postMessage({
        id,
        type: 'done',
        result: {
          ...preview({ headers, rows }),
          stats,
          details,
          plot,
          note,
          ...output,
          converted,
        },
      });
    } catch (error) {
      self.postMessage({
        id,
        type: 'error',
        message: error.message,
        fatal: Boolean(error.fatal),
      });
    }
  };
}
