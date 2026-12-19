import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/severity,finding,table_name,column_name,affected_rows,recommendation/);
