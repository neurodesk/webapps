import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { scanSourceSchema } from '@neurodesk/omop-core/source-scan';

serveOmopAnalysis({
  analyze: (bundle, params) => scanSourceSchema(bundle, params),
});
