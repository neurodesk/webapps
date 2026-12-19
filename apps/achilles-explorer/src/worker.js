import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runAchillesExplorer } from '@neurodesk/omop-core/achilles';

serveOmopAnalysis({
  analyze: (bundle, params) => runAchillesExplorer(bundle, params),
});
