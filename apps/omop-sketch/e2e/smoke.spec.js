import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /table_name,domain,records,unique_persons,records_per_person,/,
  minRows: 8,
  automationParameters: { maxUnmappedPct: 5, maxOutOfObsPct: 5, minCellCount: 5 },
  verifyOffline,
});
