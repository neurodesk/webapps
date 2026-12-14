import { readFileSync } from 'node:fs';
import { penguinResults } from '../../../test-utils/public-tables.mjs';
import { tableWorkflowTests } from '../../../test-utils/table-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));
const [rows, expected] = penguinResults['correlation-matrix'];
tableWorkflowTests(example, {
  expected,
  rows,
  plot: true,
  verifyOffline,
});
