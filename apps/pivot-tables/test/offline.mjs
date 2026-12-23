import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('palmer-penguins', 'species', 3, 'Levels', 3);
