import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runCohortOverlap } from '@neurodesk/omop-core/cohort-overlap';

serveOmopAnalysis({
  analyze: (bundle, params) => runCohortOverlap(bundle, params),
});
