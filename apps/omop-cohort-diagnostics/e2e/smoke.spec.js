import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));

omopWorkflowTests(example, {
  expected: /concept_id,concept_name,domain,prior_365_31d,prior_30_1d,day_0,post_1_30d,post_31_365d/,
  minRows: 20,
  verifyOffline,
});
