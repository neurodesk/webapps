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
  tableLabel: 'Measurement unit audit',
  extraArtifacts: ({ result, stem }) => (
    result.harmonizedCsv
      ? {
          harmonized: {
            description: 'UCUM-harmonized measurements (row-level CSV)',
            file: new File([result.harmonizedCsv], `${stem}_harmonized_measurement.csv`, { type: 'text/csv' }),
            handoffFile: null,
            viewable: false,
          },
        }
      : {}
  ),
});
