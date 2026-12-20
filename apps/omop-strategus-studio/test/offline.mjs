import { buildMiniStrategusJson, offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /module,governance_status,cohort_refs,negative_controls,effective_min_cell,findings/,
  { moduleFilter: 'all' },
  { fixture: buildMiniStrategusJson },
);
