import { buildCohortMiniOmopZip, offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /predictor,std_log_or,std_odds_ratio,train_mean,train_sd/,
  {},
  { fixture: buildCohortMiniOmopZip },
);
