import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('orthodont-growth', 'leverage', 108, 'R²', 0.256465116);
