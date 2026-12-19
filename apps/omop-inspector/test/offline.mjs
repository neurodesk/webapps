import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/person,clinical,4,4/);
