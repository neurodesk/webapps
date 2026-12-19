import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runLabHarmonizer } from '@neurodesk/omop-core/lab-harmonizer';

serveOmopAnalysis({
  analyze: (bundle, params) => runLabHarmonizer(bundle, params),
});
