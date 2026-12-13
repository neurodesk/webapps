import { readFileSync } from 'node:fs';
import { tableWorkflowTests } from '../../../test-utils/table-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));
tableWorkflowTests(example, {
  expected: 'High,DUSP1',
  rows: 400,
  selectColumn: 'log2FoldChange',
  plot: true,
  verifyOffline,
});
