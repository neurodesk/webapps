import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /table_name,action,source_column,target_column,rows_affected,status,notes/,
  minRows: 10,
  automationParameters: { targetVersion: '5.4', includeEmptyV54Tables: true, exportMigratedZip: true, minCellCount: 5 },
  verifyOffline,
});
