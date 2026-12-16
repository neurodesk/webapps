import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('orthodont-growth', 'subject', 27, 'Levels', 4);
