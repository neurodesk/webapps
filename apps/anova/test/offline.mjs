import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('palmer-penguins', 'df', 1, 'First F', 343.626275205);
