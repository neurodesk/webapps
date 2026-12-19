import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runDisclosureAudit } from '@neurodesk/omop-core/disclosure';

serveOmopAnalysis({
  analyze: (bundle, params) => runDisclosureAudit(bundle, params),
});
