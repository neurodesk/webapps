import { buildMiniAresZip, offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /release_id,cdm_source_name,cdm_version,release_date,persons,/,
  { metricFocus: 'dqd_pass_rate' },
  { fixture: buildMiniAresZip },
);
