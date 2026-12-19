import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/1,1,2020-01-15,2023-12-31/, { entryConceptIds: '1118084' });
