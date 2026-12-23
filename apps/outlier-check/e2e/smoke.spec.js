import { readFileSync } from 'node:fs';
import { tableWorkflowTests } from '../../../test-utils/table-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));
tableWorkflowTests(example, {
  expected: 'Within,582,1.9,265000',
  rows: 299,
  selectColumn: 'serum_creatinine',
  plot: true,
  verifyOffline,
});
