import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/table_name,action,source_column,target_column,rows_affected,status,notes/);
