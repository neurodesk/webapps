import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(
  /drug_concept_id,drug_name,dose_source,unit,persons,exposures,dose_eras,/,
  {
    drugFilter: '',
    persistenceWindow: 30,
  },
);
