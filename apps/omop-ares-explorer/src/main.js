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
  tableLabel: 'Cross-release Ares comparison matrix',
  extraArtifacts: ({ result, stem }) => ({
    driftTable: {
      description: 'Cross-release concept prevalence drift (CSV)',
      file: new File([result.driftCsv], `${stem}_concept_drift.csv`, { type: 'text/csv' }),
      handoffFile: null,
      viewable: false,
    },
  }),
});
