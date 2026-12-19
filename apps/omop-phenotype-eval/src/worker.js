import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runPhenotypeEvaluation } from '@neurodesk/omop-core/phenotype-eval';

serveOmopAnalysis({
  analyze: (bundle, params) => runPhenotypeEvaluation(bundle, params),
});
