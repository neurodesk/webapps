import { loadOmopFiles } from './loader.js';
import { redactText } from './privacy.js';
import { isKnownOmopTable } from './schema.js';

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

export function summarizeJsonArtifact(artifact) {
  const name = artifact?.name ?? 'artifact.json';
  const data = artifact?.data;
  if (artifact?.format === 'ndjson' || Array.isArray(data)) {
    const list = Array.isArray(data) ? data : [];
    const first = list.find(item => item && typeof item === 'object' && !Array.isArray(item));
    const cols = first ? Object.keys(first).length : '—';
    const isFhir = list.some(item => typeof item?.resourceType === 'string');
    const format = artifact?.format === 'ndjson'
      ? (isFhir ? 'fhir-ndjson' : 'ndjson')
      : (isFhir ? 'fhir-json' : 'json-array');
    return { name, rows: list.length, columns: cols, format, countedRows: list.length };
  }
  if (data && typeof data === 'object') {
    if (Array.isArray(data.CheckResults)) {
      const checks = data.CheckResults;
      const first = checks.find(item => item && typeof item === 'object');
      return {
        name,
        rows: checks.length,
        columns: first ? Object.keys(first).length : '—',
        format: 'dqd-json',
        countedRows: checks.length,
      };
    }
    if (data.resourceType === 'Bundle' && Array.isArray(data.entry)) {
      const entries = data.entry;
      const firstRes = entries.find(e => e?.resource && typeof e.resource === 'object')?.resource ?? entries[0];
      return {
        name,
        rows: entries.length,
        columns: firstRes && typeof firstRes === 'object' ? Object.keys(firstRes).length : '—',
        format: 'fhir-json',
        countedRows: entries.length,
      };
    }
    if (typeof data.resourceType === 'string' && data.resourceType.trim()) {
      return { name, rows: 1, columns: Object.keys(data).length, format: 'fhir-json', countedRows: 1 };
    }
    if (Array.isArray(data.moduleSpecifications)) {
      return {
        name,
        rows: data.moduleSpecifications.length,
        columns: Object.keys(data).length,
        format: 'strategus-json',
        countedRows: data.moduleSpecifications.length,
      };
    }
    const conceptItems = Array.isArray(data.items)
      ? data.items
      : (Array.isArray(data.expression?.items)
          ? data.expression.items
          : (Array.isArray(data.conceptSet?.expression?.items) ? data.conceptSet.expression.items : null));
    if (conceptItems) {
      const first = conceptItems.find(item => item && typeof item === 'object');
      return {
        name,
        rows: conceptItems.length,
        columns: first ? Object.keys(first).length : '—',
        format: 'concept-set-json',
        countedRows: conceptItems.length,
      };
    }
    const circeSets = Array.isArray(data.ConceptSets)
      ? data.ConceptSets
      : (Array.isArray(data.expression?.ConceptSets) ? data.expression.ConceptSets : null);
    if (circeSets) {
      return {
        name,
        rows: circeSets.length,
        columns: Object.keys(data).length,
        format: 'circe-json',
        countedRows: circeSets.length,
      };
    }
    return {
      name,
      rows: 1,
      columns: Object.keys(data).length || '—',
      format: 'json',
      countedRows: 1,
    };
  }
  return { name, rows: 0, columns: '—', format: 'json', countedRows: 0 };
}

function inferInputFormat(bundle, jsonSummaries) {
  const tableNames = bundle.tableNames ?? [];
  const fmts = new Set(jsonSummaries.map(s => s.format));
  const tableFmts = new Set(tableNames.map(n => bundle.tables?.[n]?.format).filter(Boolean));
  if (!tableFmts.size && fmts.size) {
    if (fmts.has('fhir-ndjson')) return 'FHIR R4 / NDJSON';
    if (fmts.has('fhir-json')) return 'FHIR R4 JSON';
    if (fmts.has('dqd-json')) return 'DQD JSON';
    if (fmts.has('strategus-json')) return 'Strategus JSON';
    if (fmts.has('concept-set-json')) return 'Concept Set JSON';
    if (fmts.has('circe-json')) return 'Circe Cohort JSON';
    if (fmts.has('ndjson')) return 'NDJSON';
    return 'JSON';
  }
  if (tableFmts.has('parquet')) return 'Parquet';
  const knownCount = tableNames.filter(isKnownOmopTable).length;
  const hasCoreOmop = knownCount >= 2 && (tableNames.includes('person') || tableNames.includes('concept'));
  if (tableFmts.size && fmts.size) return hasCoreOmop ? 'OMOP Tabular + JSON' : 'Tabular + JSON';
  if (hasCoreOmop) return 'OMOP Tabular';
  if (tableFmts.has('tsv') && !tableFmts.has('csv')) return 'TSV / Tabular';
  if (tableFmts.size) return 'CSV / Tabular';
  return 'JSON';
}

export function defaultPreview(bundle) {
  const tableNames = bundle.tableNames ?? [];
  const jsonArtifacts = bundle.jsonArtifacts ?? [];
  const jsonSummaries = jsonArtifacts.map(summarizeJsonArtifact);
  const headers = bundle.previewHeaders ?? ['table_name', 'rows', 'columns', 'format'];
  const rows = bundle.previewRows ?? [
    ...tableNames.map(name => {
      const t = bundle.tables[name];
      return [name, t.rows.length, t.columns.length, t.format];
    }),
    ...jsonSummaries.map(s => [s.name, s.rows, s.columns, s.format]),
  ];
  const baseRows = Number.isFinite(bundle.totalRows) ? bundle.totalRows : 0;
  const jsonRowCount = bundle.previewRows ? 0 : jsonSummaries.reduce((sum, s) => sum + s.countedRows, 0);
  const totalRows = baseRows + jsonRowCount;
  const inputFormat = bundle.inputFormat ?? inferInputFormat(bundle, jsonSummaries);
  const showCdmVersion = bundle.showCdmVersion ?? (Boolean(bundle.cdmVersion) && bundle.cdmVersion !== 'v5.x (unverified)');

  return {
    headers,
    rows,
    count: rows.length,
    cdmVersion: bundle.cdmVersion,
    cdmVersionSource: bundle.cdmVersionSource,
    inputFormat,
    showCdmVersion,
    tableNames,
    totalRows,
    jsonArtifacts: jsonSummaries.map(s => s.name),
    warnings: bundle.warnings ?? [],
    ...(Array.isArray(bundle.previewCards) ? { previewCards: bundle.previewCards } : {}),
    ...(bundle.captionSummary ? { captionSummary: bundle.captionSummary } : {}),
  };
}
