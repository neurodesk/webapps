import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import examples from '../examples.json' with { type: 'json' };
import { verifyOffline } from '../test/offline.mjs';

omopWorkflowTests(examples[0], {
  expected: /Sensitivity \(Recall\),77\.2%/,
  minRows: 6,
  automationParameters: {
    candidateDomain: 'condition_occurrence',
    candidateConceptIds: '80180',
    referenceDomain: 'condition_occurrence',
    referenceConceptIds: '192671',
  },
  verifyOffline,
});
