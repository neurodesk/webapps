import { loadOmopFiles } from './loader.js';
import { redactText } from './privacy.js';

/**
 * Shared Web Worker entrypoint for OMOP catalogue apps.
 * Parses multi-file/ZIP/Parquet OMOP inputs off the main thread once per loaded
 * dataset and caches the parsed bundle in worker memory across parameter re-runs.
 */
export function serveOmopAnalysis({ allowedTables = null, loadBundle = null, preview, analyze }) {
  const loader = loadBundle ?? ((files, opts) => loadOmopFiles(files, opts));
  let cachedBundle = null;
  let cachedFileNames = [];

  self.onmessage = async ({ data }) => {
    const { id, action, files, parameters } = data ?? {};
    if (action === 'clear') {
      cachedBundle = null;
      cachedFileNames = [];
      return;
    }

    const sensitiveTokens = [
      ...cachedFileNames,
      ...(Array.isArray(files) ? files.map(f => f?.name).filter(Boolean) : []),
      ...(parameters?.personId ? [String(parameters.personId)] : []),
    ];

    try {
      const isLoadOnly = action === 'load' || (!action && !parameters);
      if (isLoadOnly) {
        cachedBundle = null;
        cachedFileNames = [];
        self.postMessage({ id, type: 'progress', fraction: 0.05, message: 'Loading OMOP files…' });
        const bundle = await loader(files, {
          allowedTables,
          onProgress: ({ message, fraction }) => {
            self.postMessage({ id, type: 'progress', fraction, message });
          },
        });
        cachedBundle = bundle;
        cachedFileNames = Array.isArray(files) ? files.map(f => f?.name).filter(Boolean) : [];
        const previewData = preview ? await preview(bundle) : defaultPreview(bundle);
        self.postMessage({ id, type: 'done', result: previewData });
        return;
      }

      if (!cachedBundle) {
        if (!Array.isArray(files) || !files.length) {
          throw new Error('No OMOP dataset loaded. Select files first.');
        }
        self.postMessage({ id, type: 'progress', fraction: 0.05, message: 'Loading OMOP files…' });
        cachedBundle = await loader(files, {
          allowedTables,
          onProgress: ({ message, fraction }) => {
            self.postMessage({ id, type: 'progress', fraction, message });
          },
        });
        cachedFileNames = files.map(f => f?.name).filter(Boolean);
      }

      self.postMessage({ id, type: 'progress', fraction: 0.75, message: 'Running OMOP analysis…' });
      const result = await analyze(cachedBundle, parameters);
      self.postMessage({ id, type: 'progress', fraction: 0.98, message: 'Preparing results…' });
      self.postMessage({ id, type: 'done', result });
    } catch (error) {
      const safeMessage = redactText(error?.message ?? 'Analysis failed.', sensitiveTokens);
      self.postMessage({ id, type: 'error', message: safeMessage });
    }
  };
}

function defaultPreview(bundle) {
  const headers = ['table_name', 'rows', 'columns', 'format'];
  const rows = bundle.tableNames.map(name => {
    const t = bundle.tables[name];
    return [name, t.rows.length, t.columns.length, t.format];
  });
  if (bundle.jsonArtifacts.length) {
    for (const j of bundle.jsonArtifacts) {
      rows.push([j.name, 'JSON', '—', 'json']);
    }
  }
  return {
    headers,
    rows,
    count: rows.length,
    cdmVersion: bundle.cdmVersion,
    tableNames: bundle.tableNames,
    totalRows: bundle.totalRows,
    jsonArtifacts: bundle.jsonArtifacts.map(j => j.name),
    warnings: bundle.warnings,
  };
}
