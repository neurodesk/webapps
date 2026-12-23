import { verifyExampleTable } from '../../../test-utils/analysis-workflow.mjs';

export const verifyOffline = verifyExampleTable('bike-weather-regression', 'leverage', 365, 'R²', 0.654973400);
