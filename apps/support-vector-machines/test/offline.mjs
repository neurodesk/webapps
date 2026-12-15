import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';
import { studyResults } from '../../../test-utils/public-tables.mjs';

export const verifyOffline = verifyExampleTable(...studyResults['support-vector-machines']);
