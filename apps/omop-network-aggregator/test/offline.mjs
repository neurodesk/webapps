import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /stratum,sites_k,censored_sites,pooled_cases,total_person_years,pooled_ir_per_1000_py,/,
  {
    analysisMode: 'auto',
    model: 'random',
  },
);
