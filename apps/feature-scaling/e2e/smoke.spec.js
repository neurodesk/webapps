import { readFileSync } from 'node:fs';
import { tableWorkflowTests } from '../../../test-utils/table-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));
tableWorkflowTests(example, {
  expected: 'SPOT_001,-0.71669',
  rows: 144,
  plot: false,
  verifyOffline,
});
