import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runSurvivalAnalysis } from '@neurodesk/omop-core/survival';

const SURVIVAL_TABLES = new Set([
  'person',
  'observation_period',
  'death',
  'drug_era',
  'drug_exposure',
  'condition_occurrence',
  'procedure_occurrence',
  'measurement',
  'observation',
  'visit_occurrence',
  'cohort',
  'concept',
  'concept_ancestor',
  'cdm_source',
]);

serveOmopAnalysis({
  allowedTables: SURVIVAL_TABLES,
  analyze: (bundle, params) => runSurvivalAnalysis(bundle, params),
});
