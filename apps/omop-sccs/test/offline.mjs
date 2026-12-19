import { buildCohortMiniOmopZip, offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /risk_window,events,person_years,irr,ci_95_lower,ci_95_upper,p_value/,
  {},
  { fixture: buildCohortMiniOmopZip },
);
