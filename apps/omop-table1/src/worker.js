import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { buildCohortTable1 } from '@neurodesk/omop-core/table1';

serveOmopAnalysis({
  analyze: (bundle, params) => buildCohortTable1(bundle, params),
});
