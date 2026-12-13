import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('synthetic-monthly', 'forecast', 12, 'Next', 15.60562611);
