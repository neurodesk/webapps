import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runCohortDiagnostics } from '@neurodesk/omop-core/diagnostics';

serveOmopAnalysis({
  analyze: (bundle, params) => runCohortDiagnostics(bundle, params),
});
