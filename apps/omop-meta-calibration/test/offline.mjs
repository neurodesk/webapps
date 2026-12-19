import { buildCohortMiniOmopZip, offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /role,site_or_summary,outcome,rr_or_hr,ci_95_lower,ci_95_upper,log_rr,se_log_rr,p_value/,
  {},
  { fixture: buildCohortMiniOmopZip },
);
