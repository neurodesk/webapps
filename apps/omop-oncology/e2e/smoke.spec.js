import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import examples from '../examples.json' with { type: 'json' };
import { verifyOffline } from '../test/offline.mjs';

omopWorkflowTests(examples[0], {
  expected: /1L,paclitaxel,22,22,13\.9%,147 \(145–151\),8\.0,186/,
  minRows: 5,
  automationParameters: { indexConditionIds: '', regimenDrugIds: '' },
  verifyOffline,
});
