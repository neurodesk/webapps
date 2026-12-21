import { buildCohortMiniOmopZip, offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /omop_table,synthetic_rows,reference_rows,rows_per_syn_person,synthesis_notes/,
  {
    targetPersons: 40,
    targetCdmVersion: '5.5',
    privacyNoise: 'medium',
  },
  {
    fixture: buildCohortMiniOmopZip,
  },
);
