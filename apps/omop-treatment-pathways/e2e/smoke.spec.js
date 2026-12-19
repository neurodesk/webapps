import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /pathway,lines,persons,share_of_treated_pct/,
  minRows: 3,
  automationParameters: {
    targetDomain: 'condition_occurrence',
    targetConceptIds: '80180',
    eventConceptIds: '1118084,1124300',
    minCellCount: 0,
  },
  verifyOffline,
});
