import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('synthetic-measurements', 'observed', 4, 'χ²', 4.2857142857);
