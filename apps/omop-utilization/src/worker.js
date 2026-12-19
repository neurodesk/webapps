import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runUtilizationProfile } from '@neurodesk/omop-core/utilization';

serveOmopAnalysis({
  allowedTables: ['visit_occurrence', 'observation_period', 'death', 'cost', 'concept', 'concept_ancestor'],
  analyze: (bundle, params) => runUtilizationProfile(bundle, params),
});
