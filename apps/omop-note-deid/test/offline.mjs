import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/category_id,phi_category,severity,notes_affected,total_matches,share_of_notes_pct,action/);
