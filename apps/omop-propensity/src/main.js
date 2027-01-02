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
  tableLabel: 'Adjusted patient feature matrix',
  extraArtifacts: ({ result, stem }) => ({
    balance: {
      description: 'Before/After Covariate Balance (CSV)',
      file: new File([result.balanceCsv], `${stem}_balance.csv`, { type: 'text/csv' }),
      viewable: false,
    },
  }),
});
