import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runNoteDeidAudit } from '@neurodesk/omop-core/note-deid';

serveOmopAnalysis({
  analyze: (bundle, params) => runNoteDeidAudit(bundle, params),
});
