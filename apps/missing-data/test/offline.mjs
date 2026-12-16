import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('palmer-penguins', 'bill_length_mm', 344, 'Filled', 8);
