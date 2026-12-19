import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/1127433,Acetaminophen 325 MG Oral Tablet/, {
  seedConceptIds: '1125315',
});
