import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { exploreVocabulary, listVocabDomains } from '@neurodesk/omop-core/vocab';

const VOCAB_TABLES = new Set([
  'concept',
  'concept_ancestor',
  'concept_relationship',
  'concept_synonym',
  'domain',
  'vocabulary',
  'cdm_source',
]);

serveOmopAnalysis({
  allowedTables: VOCAB_TABLES,
  preview: bundle => ({
    headers: ['table_name', 'rows', 'columns', 'format'],
    rows: [
      ...bundle.tableNames.map(name => [name, bundle.tables[name].rows.length, bundle.tables[name].columns.length, bundle.tables[name].format]),
      ...bundle.jsonArtifacts.map(j => [j.name, 'JSON', '—', 'json']),
    ],
    count: bundle.tableNames.length + bundle.jsonArtifacts.length,
    cdmVersion: bundle.cdmVersion,
    tableNames: bundle.tableNames,
    totalRows: bundle.totalRows,
    jsonArtifacts: bundle.jsonArtifacts.map(j => j.name),
    warnings: bundle.warnings,
    availableDomains: listVocabDomains(bundle.tables),
  }),
  analyze: (bundle, params) => exploreVocabulary(bundle, params),
});
