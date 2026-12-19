import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { mapSourceCodes } from '@neurodesk/omop-core/code-mapper';

serveOmopAnalysis({
  analyze: (bundle, params) => mapSourceCodes(bundle, params),
});
