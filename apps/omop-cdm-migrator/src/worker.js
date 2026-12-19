import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runCdmMigrator } from '@neurodesk/omop-core/cdm-migrator';

serveOmopAnalysis({
  analyze: (bundle, params) => runCdmMigrator(bundle, params),
});
