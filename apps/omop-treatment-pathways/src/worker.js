import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runTreatmentPathways } from '@neurodesk/omop-core/pathways';

serveOmopAnalysis({
  analyze: (bundle, params) => runTreatmentPathways(bundle, params),
});
