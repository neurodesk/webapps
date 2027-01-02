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
  tableLabel: 'Patient-level feature matrix',
  extraArtifacts: ({ result, stem }) => ({
    table1: {
      description: 'Comparative Table 1 (CSV)',
      file: new File([result.table1Csv], `${stem}_table1.csv`, { type: 'text/csv' }),
      viewable: false,
    },
  }),
});
