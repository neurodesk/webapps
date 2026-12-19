import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));

omopWorkflowTests(example, {
  expected: /subject_id,arm,treatment,index_date,propensity_score,preference_score,weight/,
  minRows: 1000,
  automationParameters: {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    method: 'iptw_ate',
  },
  verifyOffline,
});
