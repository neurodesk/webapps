import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runUtilizationProfile } from '@neurodesk/omop-core/utilization';

const UTILIZATION_TABLES = new Set([
  'person',
  'visit_occurrence',
  'observation_period',
  'death',
  'cost',
  'concept',
  'concept_ancestor',
  'cdm_source',
]);

serveOmopAnalysis({
  allowedTables: UTILIZATION_TABLES,
  analyze: (bundle, params) => runUtilizationProfile(bundle, params),
});
