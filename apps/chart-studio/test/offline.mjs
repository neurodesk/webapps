import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('bike-daily', 'value', 731, 'Displayed', 731);
