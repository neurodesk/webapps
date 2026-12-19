import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { inspectOmopDataset } from '@neurodesk/omop-core/inspector';

serveOmopAnalysis({
  analyze: (bundle, params) => inspectOmopDataset(bundle, params),
});
