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
  tableLabel: 'Privacy & disclosure findings',
  extraArtifacts: ({ result, stem }) => ({
    crossTab: {
      description: 'Suppressed Cross-Tab (CSV)',
      file: new File([result.crossTabCsv], `${stem}_suppressed_crosstab.csv`, { type: 'text/csv' }),
      handoffFile: null,
      viewable: false,
    },
    deidPerson: {
      description: 'De-identified Person (CSV)',
      file: new File([result.deidPersonCsv], `${stem}_deid_person.csv`, { type: 'text/csv' }),
      handoffFile: null,
      viewable: false,
    },
    ...(result.deidObsCsv
      ? {
          deidObs: {
            description: 'Date-Shifted Observation Period (CSV)',
            file: new File([result.deidObsCsv], `${stem}_deid_observation_period.csv`, { type: 'text/csv' }),
            handoffFile: null,
            viewable: false,
          },
        }
      : {}),
  }),
});
