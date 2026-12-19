import { readFileSync } from 'node:fs';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));

omopWorkflowTests(example, {
  expected: /1125315,Acetaminophen,Drug,RxNorm/,
  minRows: 7,
  automationParameters: { seedConceptIds: '1125315', includeDescendants: true },
  verifyOffline,
});
