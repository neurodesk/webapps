import { readFileSync } from 'node:fs';
import { buildCohortMiniOmopZip, omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /model,term,hazard_ratio,ci_95_lower,ci_95_upper,log_hr,se_log_hr,p_value,notes[\s\S]*Competing-Risk Cox PH \(Death\)/,
  minRows: 3,
  fixture: buildCohortMiniOmopZip,
  automationParameters: {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    followUpDays: 365,
    minCellCount: 5,
  },
  verifyOffline,
});
