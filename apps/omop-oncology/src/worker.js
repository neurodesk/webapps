import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runOncologyEpisodes } from '@neurodesk/omop-core/oncology';

serveOmopAnalysis({
  analyze: (bundle, params) => runOncologyEpisodes(bundle, params),
});
