import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { buildOmopCohort } from '@neurodesk/omop-core/cohort';

serveOmopAnalysis({
  analyze: (bundle, params) => buildOmopCohort(bundle, params),
});
