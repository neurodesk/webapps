import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { previewStrategusBundle, runStrategusStudio } from '@neurodesk/omop-core/strategus-studio';

serveOmopAnalysis({
  preview: bundle => previewStrategusBundle(bundle),
  analyze: (bundle, params) => runStrategusStudio(bundle, params),
});
