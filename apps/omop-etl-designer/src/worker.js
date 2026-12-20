import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runEtlDesigner } from '@neurodesk/omop-core/etl-designer';

serveOmopAnalysis({
  analyze: (bundle, params) => runEtlDesigner(bundle, params),
});
