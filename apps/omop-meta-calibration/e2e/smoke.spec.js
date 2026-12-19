import { readFileSync } from 'node:fs';
import { buildCohortMiniOmopZip, omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /role,site_or_summary,outcome,rr_or_hr,ci_95_lower,ci_95_upper,log_rr,se_log_rr,p_value/,
  minRows: 3,
  fixture: buildCohortMiniOmopZip,
  automationParameters: {
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    negativeControlIds: '',
    followUpDays: 365,
  },
  verifyOffline,
});
