import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import examples from '../examples.json' with { type: 'json' };
import { verifyOffline } from '../test/offline.mjs';

omopWorkflowTests(examples[0], {
  expected: /Celecoxib ∩ GI Bleed,2,355,13\.5%/,
  minRows: 4,
  automationParameters: {
    cohortSpecs: 'Osteoarthritis=80180; GI Bleed=192671',
    sourceMode: 'auto',
    minCellCount: 0,
  },
  verifyOffline,
});
