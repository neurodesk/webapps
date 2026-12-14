import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('orthodont-growth', 'random_intercept', 108, 'Slope', 0.66018518);
