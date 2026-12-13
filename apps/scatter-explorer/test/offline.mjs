import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('synthetic-measurements', 'fitted', 96, 'Slope', 0.6062985);
