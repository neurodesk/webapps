import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /category_id,phi_category,severity,notes_affected,total_matches,share_of_notes_pct,action/,
  minRows: 1,
  automationParameters: { redactDates: true, redactNames: true, minCellCount: 5 },
  verifyOffline,
});
