import { readFileSync } from 'node:fs';
import { buildCohortMiniOmopZip, omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /risk_window,events,person_years,irr,ci_95_lower,ci_95_upper,p_value/,
  minRows: 2,
  fixture: buildCohortMiniOmopZip,
  automationParameters: {
    exposureDomain: 'drug_era',
    exposureConceptIds: '1118084',
    outcomeDomain: 'condition_occurrence',
    outcomeConceptIds: '192671',
    riskWindowEndOffset: 30,
    minCellCount: 0,
  },
  verifyOffline,
});
