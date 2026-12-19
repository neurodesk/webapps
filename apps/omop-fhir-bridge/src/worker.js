import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runFhirToOmopBridge } from '@neurodesk/omop-core/fhir-bridge';

serveOmopAnalysis({
  analyze: (bundle, params) => runFhirToOmopBridge(bundle, params),
});
