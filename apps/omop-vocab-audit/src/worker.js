import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runVocabAudit } from '@neurodesk/omop-core/vocab-audit';

serveOmopAnalysis({
  analyze: (bundle, params) => runVocabAudit(bundle, params),
});
