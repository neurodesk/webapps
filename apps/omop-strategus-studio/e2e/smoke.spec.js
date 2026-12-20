import { readFileSync } from 'node:fs';
import { buildMiniStrategusJson, omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /module,governance_status,cohort_refs,negative_controls,effective_min_cell,findings/,
  minRows: 9,
  automationParameters: { moduleFilter: 'all', governanceMinCellCount: 5, enforceGovernanceFloor: true },
  fixture: buildMiniStrategusJson,
  verifyOffline,
});
