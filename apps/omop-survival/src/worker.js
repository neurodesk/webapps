import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runSurvivalAnalysis } from '@neurodesk/omop-core/survival';

serveOmopAnalysis({
  allowedTables: ['person', 'observation_period', 'death', 'drug_era', 'drug_exposure', 'condition_occurrence', 'visit_occurrence', 'cohort', 'concept', 'concept_ancestor'],
  analyze: (bundle, params) => runSurvivalAnalysis(bundle, params),
});
