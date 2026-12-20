import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runStrategusStudio } from '@neurodesk/omop-core/strategus-studio';

serveOmopAnalysis({
  analyze: (bundle, params) => runStrategusStudio(bundle, params),
});
