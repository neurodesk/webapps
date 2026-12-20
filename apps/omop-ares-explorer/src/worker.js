import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { loadAresBundle, runAresExplorer } from '@neurodesk/omop-core/ares-explorer';

serveOmopAnalysis({
  loadBundle: (files, opts) => loadAresBundle(files, opts),
  analyze: (bundle, params) => runAresExplorer(bundle, params),
});
