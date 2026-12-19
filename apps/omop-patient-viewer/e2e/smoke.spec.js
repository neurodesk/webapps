import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));

omopWorkflowTests(example, {
  expected: /day_from_index,event_date,end_date,domain,concept_id,concept_name,detail/,
  minRows: 80,
  automationParameters: { personId: '1', indexConceptId: '1118084' },
  verifyOffline,
});
