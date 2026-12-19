import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/visit_concept_id,care_setting,visits,unique_patients,share_of_visits_pct,visits_per_1000_py/);
