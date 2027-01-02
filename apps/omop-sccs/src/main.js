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
  tableLabel: 'SCCS incidence rate ratios',
  extraArtifacts: ({ result, stem }) => ({
    personWindows: {
      description: 'Case person-time windows (patient-level CSV)',
      file: new File([result.personWindowsCsv], `${stem}_sccs_case_windows.csv`, { type: 'text/csv' }),
      handoffFile: null,
      viewable: false,
    },
  }),
});
