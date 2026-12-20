import { readFileSync } from 'node:fs';
import { buildMiniAresZip, omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /release_id,cdm_source_name,cdm_version,release_date,persons,/,
  minRows: 3,
  automationParameters: { metricFocus: 'dqd_pass_rate', minCellCount: 5 },
  fixture: buildMiniAresZip,
  verifyOffline,
});
