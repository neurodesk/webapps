import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /source_table,concept_id,concept_name,vocabulary,issue_type,/,
  {
    focusTable: 'all',
  },
);
