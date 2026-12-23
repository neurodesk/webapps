import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('ckd-clinical-labs', 'hemoglobin', 400, 'Filled', 778);
