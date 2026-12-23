import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { collectFhirEntries, runFhirToOmopBridge } from '@neurodesk/omop-core/fhir-bridge';

function formatResourceTypes(entries) {
  const counts = new Map();
  for (const { resource } of entries) {
    const rt = resource?.resourceType;
    if (rt) counts.set(rt, (counts.get(rt) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!sorted.length) return '—';
  if (sorted.length === 1) return sorted[0][0];
  const shown = sorted.slice(0, 4).map(([rt, n]) => `${rt} (${n.toLocaleString('en-US')})`);
  if (sorted.length > 4) shown.push(`+${sorted.length - 4} more`);
  return shown.join(', ');
}

function previewFhirBundle(bundle) {
  const rows = [];
  let totalResources = 0;
  for (const art of bundle.jsonArtifacts ?? []) {
    const entries = collectFhirEntries([art]);
    totalResources += entries.length;
    const fmt = art.format === 'ndjson' ? 'fhir-ndjson' : 'fhir-json';
    rows.push([art.name, entries.length, formatResourceTypes(entries), fmt]);
  }
  const tableNames = bundle.tableNames ?? [];
  for (const name of tableNames) {
    const t = bundle.tables[name];
    rows.push([name, t.rows.length, `${t.columns.length} columns`, t.format]);
  }
  const fileCount = (bundle.jsonArtifacts?.length ?? 0) + tableNames.length;
  const previewCards = [
    { label: 'Input Format', value: 'FHIR R4' },
    { label: 'Files', value: fileCount },
    { label: 'Total Resources', value: totalResources },
  ];
  if (tableNames.length) {
    previewCards.push({ label: 'Vocab Tables', value: tableNames.length });
  }
  const cdmVersion = tableNames.length && bundle.cdmVersion && bundle.cdmVersion !== 'v5.x (unverified)'
    ? bundle.cdmVersion
    : 'FHIR R4';
  const captionSummary = `${totalResources.toLocaleString('en-US')} FHIR R4 resource(s)${tableNames.length ? ` · ${tableNames.length} vocab table(s)` : ''}`;
  return {
    headers: ['source_file', 'resources_or_rows', 'resource_types', 'format'],
    rows,
    count: rows.length,
    cdmVersion,
    tableNames,
    totalRows: totalResources + (bundle.totalRows ?? 0),
    jsonArtifacts: (bundle.jsonArtifacts ?? []).map(j => j.name),
    warnings: bundle.warnings ?? [],
    previewCards,
    captionSummary,
  };
}

serveOmopAnalysis({
  preview: bundle => previewFhirBundle(bundle),
  analyze: (bundle, params) => runFhirToOmopBridge(bundle, params),
});
