import { readFileSync } from 'node:fs';
import { buildCohortMiniOmopZip, omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));

omopWorkflowTests(example, {
  expected: /omop_table,synthetic_rows,reference_rows,rows_per_syn_person,synthesis_notes/,
  minRows: 8,
  automationParameters: { targetPersons: 40, targetCdmVersion: '5.5', privacyNoise: 'medium', minCellCount: 5 },
  fixture: buildCohortMiniOmopZip,
  verifyOffline,
});
