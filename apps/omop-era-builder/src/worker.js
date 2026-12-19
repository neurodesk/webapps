import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { buildOmopEras } from '@neurodesk/omop-core/eras';

serveOmopAnalysis({
  analyze: (bundle, params) => buildOmopEras(bundle, params),
});
