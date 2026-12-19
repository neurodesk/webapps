import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/\[redacted rare value\],\[redacted rare value\],condition_occurrence,<5,UNMAPPED,0,redacted_rare,0,No matching concept/);
