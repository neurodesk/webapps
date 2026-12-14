import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('osc-aus-systolic', 'difference', 247, 'Bias', 2.6194332);
