import { buildCohortMiniOmopZip, offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /model,term,hazard_ratio,ci_95_lower,ci_95_upper,log_hr,se_log_hr,p_value,notes/,
  {},
  { fixture: buildCohortMiniOmopZip },
);
