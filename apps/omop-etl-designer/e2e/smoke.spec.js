import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /source_table,source_column,inferred_type,completeness_pct,omop_target_table,/,
  minRows: 20,
  automationParameters: { targetCdmVersion: '5.5', includeDqdbtTests: true, minCellCount: 5 },
  verifyOffline,
});
