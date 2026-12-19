import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/\[redacted rare value\],\[redacted rare value\],condition_occurrence,<5,SUGGESTED,.*192671/);
