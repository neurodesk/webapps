import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('palmer-penguins', 'fitted', 342, 'Slope', 49.685566406);
