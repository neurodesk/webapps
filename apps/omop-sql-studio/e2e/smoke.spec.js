import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import examples from '../examples.json' with { type: 'json' };
import { verifyOffline } from '../test/offline.mjs';

omopWorkflowTests(examples[0], {
  expected: /Osteoarthritis/,
  minRows: 5,
  verifyOffline,
});
