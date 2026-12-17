import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('orthodont-growth', 'subject', 108, 'Columns', 3);
