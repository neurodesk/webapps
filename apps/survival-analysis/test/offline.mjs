import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('synthetic-followup', 'survival', 96, 'Hazard ratio', 1.21833734);
