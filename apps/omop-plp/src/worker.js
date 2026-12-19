import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runPatientLevelPrediction } from '@neurodesk/omop-core/plp';

serveOmopAnalysis({
  analyze: (bundle, params) => runPatientLevelPrediction(bundle, params),
});
