import { readFileSync } from 'node:fs';
import { tableWorkflowTests } from '../../../test-utils/table-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));
tableWorkflowTests(example, {
  expected: '-5.2077,-3.9687875,29,',
  rows: 8,
  plot: true,
  verifyOffline,
});
