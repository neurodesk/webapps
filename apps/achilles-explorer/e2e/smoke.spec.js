import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));

omopWorkflowTests(example, {
  expected: /1,Number of persons,,All persons,2694,100\.0%/,
  minRows: 40,
  verifyOffline,
});
