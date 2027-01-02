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
  tableLabel: 'Temporal characterization',
  extraArtifacts: ({ result, stem }) => (result.incidenceCsv
    ? {
        incidence: {
          description: 'Incidence Rates (CSV)',
          file: new File([result.incidenceCsv], `${stem}_incidence_rates.csv`, { type: 'text/csv' }),
          viewable: false,
        },
      }
    : {}),
});
