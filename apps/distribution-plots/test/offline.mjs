import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('palmer-penguins', 'median', 3, 'Observations', 342);
