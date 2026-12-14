import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('synthetic-measurements', 'mutual_information', 3, 'Selected', 3);
