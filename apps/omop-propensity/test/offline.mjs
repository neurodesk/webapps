import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/subject_id,arm,treatment,index_date,propensity_score,preference_score,weight/, { method: 'iptw_ate' });
