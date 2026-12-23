import { defaultPreview, serveOmopAnalysis } from '@neurodesk/omop-core/worker';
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
    ...defaultPreview(bundle),
    availableDomains: listVocabDomains(bundle.tables),
  }),
  analyze: (bundle, params) => exploreVocabulary(bundle, params),
});
