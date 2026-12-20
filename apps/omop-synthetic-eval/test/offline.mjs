import { buildMiniSyntheticPairZip, offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /dimension,metric,value,target_guideline,status,details/,
  { topConcepts: 50 },
  { fixture: buildMiniSyntheticPairZip },
);
