import { readFileSync } from 'node:fs';
import { buildCohortMiniOmopZip, omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /predictor,std_log_or,std_odds_ratio,train_mean,train_sd/,
  minRows: 3,
  fixture: buildCohortMiniOmopZip,
  automationParameters: {
    targetDomain: 'condition_occurrence',
    targetConceptIds: '80180',
    outcomeConceptIds: '192671',
    tarEndDays: 365,
    minCellCount: 0,
  },
  verifyOffline,
});
