import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runSccsAnalysis } from '@neurodesk/omop-core/sccs';

serveOmopAnalysis({
  analyze: (bundle, params) => runSccsAnalysis(bundle, params),
});
