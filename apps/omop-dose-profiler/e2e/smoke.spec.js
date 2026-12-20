import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import examples from '../examples.json' with { type: 'json' };
import { verifyOffline } from '../test/offline.mjs';

omopWorkflowTests(examples[0], {
  expected: /—,Heparin,prescriptions_daily,UNIT,82,233,168,10000\.0,15000\.0,15000\.0,45000\.0,4\.0,/,
  minRows: 20,
  automationParameters: {
    drugFilter: '',
    persistenceWindow: 30,
    maxDrugs: 25,
    minCellCount: 0,
  },
  verifyOffline,
});
