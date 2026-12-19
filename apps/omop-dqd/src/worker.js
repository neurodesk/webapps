import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { evaluateOmopDqd } from '@neurodesk/omop-core/dqd';

serveOmopAnalysis({
  analyze: (bundle, params) => evaluateOmopDqd(bundle, params),
});
