import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runSyntheticGen } from '@neurodesk/omop-core/synthetic-gen';

serveOmopAnalysis({
  analyze: (bundle, params) => runSyntheticGen(bundle, params),
});
