import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runMetaCalibration } from '@neurodesk/omop-core/meta-calibration';

serveOmopAnalysis({
  analyze: (bundle, params) => runMetaCalibration(bundle, params),
});
