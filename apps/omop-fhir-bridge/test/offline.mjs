import { buildMiniFhirNdjson, offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /fhir_resource_type,omop_cdm_table,fhir_resources,omop_rows_emitted,standard_mapped_pct/,
  {},
  { fixture: buildMiniFhirNdjson },
);
