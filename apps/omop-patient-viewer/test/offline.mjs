import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/Gastrointestinal hemorrhage/, {
  personId: '1',
  indexConceptId: '1118084',
});
