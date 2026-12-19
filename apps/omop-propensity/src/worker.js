import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runPropensityBalance } from '@neurodesk/omop-core/propensity';

serveOmopAnalysis({
  analyze: (bundle, params) => runPropensityBalance(bundle, params),
});
