import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /table_name,domain,records,unique_persons,records_per_person,/,
  {
    maxUnmappedPct: 5,
  },
);
