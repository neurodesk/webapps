import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /visit_concept_id,care_setting,visits,unique_patients,share_of_visits_pct,visits_per_1000_py/,
  minRows: 4,
  automationParameters: { readmissionWindowDays: 30, minCellCount: 5 },
  verifyOffline,
});
