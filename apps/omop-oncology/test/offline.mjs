import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /line,regimen,episodes,unique_patients,share_pct,median_duration_days,median_cycles,median_ttnt_days/,
  { indexConditionIds: '', regimenDrugIds: '' },
);
