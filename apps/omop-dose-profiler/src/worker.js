import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runDoseProfiler } from '@neurodesk/omop-core/dose-profiler';

serveOmopAnalysis({
  analyze: (bundle, params) => runDoseProfiler(bundle, params),
});
