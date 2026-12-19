import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));

omopWorkflowTests(example, {
  expected: /cohort_definition_id,subject_id,cohort_start_date,cohort_end_date/,
  minRows: 1800,
  automationParameters: { entryDomain: 'drug_era', entryConceptIds: '1118084', priorObsDays: 365 },
  verifyOffline,
});
