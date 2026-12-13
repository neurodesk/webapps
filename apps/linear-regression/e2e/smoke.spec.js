import { readFileSync } from 'node:fs';
import { tableWorkflowTests } from '../../../test-utils/table-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));
tableWorkflowTests(example, {
  expected: /^2\.635095\d*,-2\.170095\d*,SPOT_001,/m,
  rows: 144,
  plot: true,
  verifyOffline,
});
