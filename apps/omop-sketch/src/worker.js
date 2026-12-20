import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runOmopSketch } from '@neurodesk/omop-core/sketch';

serveOmopAnalysis({
  analyze: (bundle, params) => runOmopSketch(bundle, params),
});
