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
  tableLabel: 'Column schema profile',
  extraArtifacts: ({ result, stem }) => ({
    mappingSpec: {
      description: 'Mapping Spec (JSON)',
      file: new File([JSON.stringify(result.mappingSpecJson, null, 2)], `${stem}_mapping.json`, { type: 'application/json' }),
      viewable: false,
    },
    sql: {
      description: 'Starter ETL (SQL)',
      file: new File([result.sql], `${stem}_etl.sql`, { type: 'text/sql' }),
      viewable: false,
    },
  }),
});
