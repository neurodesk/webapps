import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('synthetic-wave', 'amplitude', 256, 'Peak Hz', 8);
