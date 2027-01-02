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
  tableLabel: 'Constructed OMOP eras',
  extraArtifacts: ({ result, stem }) => ({
    adherence: {
      description: 'Adherence & Duration Summary (CSV)',
      file: new File([result.adherenceCsv], `${stem}_adherence.csv`, { type: 'text/csv' }),
      viewable: false,
    },
  }),
});
