import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /source_table,source_column,inferred_type,completeness_pct,omop_target_table,/,
  {
    targetCdmVersion: '5.5',
  },
);
