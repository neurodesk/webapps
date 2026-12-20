import { readFileSync } from 'node:fs';
import { buildMiniSyntheticPairZip, omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /dimension,metric,value,target_guideline,status,details/,
  minRows: 8,
  automationParameters: { topConcepts: 50, maxPrivacySample: 500, minCellCount: 5 },
  fixture: buildMiniSyntheticPairZip,
  verifyOffline,
});
