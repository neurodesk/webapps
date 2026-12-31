import { csvFiles } from './csv.js';
import { describeMissingImpact, missing, preview, readTable } from './table.js';

function computeSharedKeyMatches(left, right) {
  if (!left?.headers?.length || !right?.headers?.length) return {};
  const rightIndex = new Map(right.headers.map((name, i) => [name, i]));
  const matches = {};
  left.headers.forEach((name, i) => {
    if (!rightIndex.has(name)) return;
    const j = rightIndex.get(name);
    const rightValues = new Set();
    for (const row of right.rows) {
      const value = row[j];
      if (!missing(value)) rightValues.add(value);
    }
    const seen = new Set();
    for (const row of left.rows) {
      const value = row[i];
      if (!missing(value) && rightValues.has(value)) seen.add(value);
    }
    matches[name] = seen.size;
  });
  return matches;
}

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
    let primaryTable = null;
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
      primaryTable = table;
      if (!parameters) {
        const previews = tables.map(item => preview(item));
        const primary = previews[0] ?? preview(table);
        const notices = [...new Set(tables.flatMap(item => item.notices ?? []))];
        const visibleNotices = [...new Set(tables.flatMap(item => item.visibleNotices ?? []))];
        self.postMessage({
          id,
          type: 'done',
          result: {
            ...primary,
            previews,
            columns: table.columns,
            secondary: others.map(item => item.columns),
            counts: tables.map(item => item.rows.length),
            sharedKeyMatches: others[0] ? computeSharedKeyMatches(table, others[0]) : {},
            notices,
            visibleNotices,
          },
        });
        if (typeof analyze?.prewarm === 'function') {
          void analyze.prewarm();
        }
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
      let message = error.message;
      if (
        primaryTable?.rows?.length
        && parameters?.features?.length
        && /\bcomplete\s+(?:observation|row)/i.test(message)
        && !/most missing/i.test(message)
      ) {
        const involved = [
          ...(parameters.target ? [parameters.target] : []),
          ...(parameters.group ? [parameters.group] : []),
          ...parameters.features,
        ];
        const impact = describeMissingImpact(primaryTable, involved);
        if (impact?.worst) {
          message += ' Only ' + impact.complete.toLocaleString('en-US') + ' of ' +
            impact.total.toLocaleString('en-US') + ' rows are complete across the selected columns. Most missing: ' +
            impact.worst.name + ' (' + impact.worst.missing.toLocaleString('en-US') + ' missing).';
        }
      }
      self.postMessage({
        id,
        type: 'error',
        message,
        fatal: Boolean(error.fatal),
      });
    }
  };
}
