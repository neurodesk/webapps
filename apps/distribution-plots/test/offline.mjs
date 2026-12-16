import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('orthodont-growth', 'median', 4, 'Groups', 4);
