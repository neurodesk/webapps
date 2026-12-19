import { offlineOmopWorkflow } from '../../../test-utils/omop-workflow.mjs';

export const verifyOffline = offlineOmopWorkflow(/pk_person_unique,Conformance,Relational,person,PASS/);
