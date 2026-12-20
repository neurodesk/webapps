import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import examples from '../examples.json' with { type: 'json' };
import { verifyOffline } from '../test/offline.mjs';

omopWorkflowTests(examples[0], {
  expected: /Appendicitis,12,Random \(DL\),0\.976,0\.880–1\.084,/,
  minRows: 9,
  automationParameters: {
    analysisMode: 'auto',
    model: 'fixed',
    minCellCount: 0,
  },
  verifyOffline,
});
