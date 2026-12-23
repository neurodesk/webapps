import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));

omopWorkflowTests(example, {
  expected: /section,cohort_id,stratum,subjects_or_cases,person_years,rate_per_1000_py/,
  minRows: 40,
  verifyOffline,
});
