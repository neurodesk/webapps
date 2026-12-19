import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /concept_id,measurement_name,records,persons,numeric_rows/,
  minRows: 5,
  automationParameters: {
    targetUnitSystem: 'conventional',
    minCellCount: 0,
  },
  verifyOffline,
});
