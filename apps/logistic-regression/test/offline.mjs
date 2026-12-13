import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('synthetic-measurements', 'probability', 96, 'Pseudo R²', 0.42047744);
