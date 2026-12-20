import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { loadSyntheticPairBundle, runSyntheticEval } from '@neurodesk/omop-core/synthetic-eval';

serveOmopAnalysis({
  loadBundle: (files, opts) => loadSyntheticPairBundle(files, opts),
  analyze: (bundle, params) => runSyntheticEval(bundle, params),
});
