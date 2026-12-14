import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('synthetic-monthly', 'seasonal', 96, 'Lag 1', 0.89349568);
