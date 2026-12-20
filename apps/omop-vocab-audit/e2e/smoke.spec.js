import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import examples from '../examples.json' with { type: 'json' };
import { verifyOffline } from '../test/offline.mjs';

omopWorkflowTests(examples[0], {
  expected: /condition_era,0,No matching concept \(0\),—,UNMAPPED,/,
  minRows: 1,
  automationParameters: {
    focusTable: 'all',
    includeUnmapped: true,
    minCellCount: 5,
  },
  verifyOffline,
});
