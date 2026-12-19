import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /metric,estimate,ci_95,numerator,denominator,notes/,
  {
    candidateDomain: 'condition_occurrence',
    candidateConceptIds: '80180',
    referenceConceptIds: '192671',
  },
);
