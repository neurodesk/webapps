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
  tableLabel: 'OMOP cohort entries',
  extraArtifacts: ({ result, stem }) => ({
    sql: {
      description: 'DuckDB / PostgreSQL SQL',
      file: new File([result.sql], `${stem}.sql`, { type: 'text/sql' }),
      viewable: false,
    },
    circe: {
      description: 'Circe Cohort Definition (JSON)',
      file: new File([JSON.stringify(result.circeJson, null, 2)], `${stem}_circe.json`, { type: 'application/json' }),
      viewable: false,
    },
  }),
});
