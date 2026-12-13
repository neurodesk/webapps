import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('synthetic-measurements', 'difference', 96, 'Bias', -0.01300937);
