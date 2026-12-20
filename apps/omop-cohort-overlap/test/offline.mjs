import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /exclusive_intersection,cohorts_in_set,persons,pct_of_union/,
  {
    cohortSpecs: 'Osteoarthritis=80180; GI Bleed=192671',
    sourceMode: 'auto',
  },
);
