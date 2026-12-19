import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runSqlStudio } from '@neurodesk/omop-core/sql-studio';

serveOmopAnalysis({
  analyze: (bundle, params) => runSqlStudio(bundle, params),
});
