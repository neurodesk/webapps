import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('adelie-mass', 'replicate', 1000, 'Lower', 3631.096854305);
