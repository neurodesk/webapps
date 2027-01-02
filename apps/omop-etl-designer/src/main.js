import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountOmopWorkspace } from '@neurodesk/omop-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountOmopWorkspace({
  contract,
  examples,
  workerUrl,
  version: pkg.version,
  tableLabel: 'OMOP ETL column mapping specification',
  extraArtifacts: ({ result, stem }) => ({
    dbtSql: {
      description: 'Reproducible dbt-core OMOP CDM SQL models',
      file: new File([result.dbtSql], `${stem}_omop_dbt_models.sql`, { type: 'text/plain' }),
      handoffFile: null,
      viewable: false,
    },
    carrotSpec: {
      description: 'Carrot-CDM mapping rules & dqdbt schema tests (JSON)',
      file: new File([result.carrotSpecJson], `${stem}_carrot_dqdbt_spec.json`, { type: 'application/json' }),
      handoffFile: null,
      viewable: false,
    },
  }),
});
