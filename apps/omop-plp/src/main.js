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
  tableLabel: 'Model predictor coefficients',
  extraArtifacts: ({ result, stem }) => ({
    calibration: {
      description: 'Calibration by risk bin (CSV)',
      file: new File([result.calibrationCsv], `${stem}_plp_calibration.csv`, { type: 'text/csv' }),
      viewable: false,
    },
    predictions: {
      description: 'Held-out test predictions (patient-level CSV)',
      file: new File([result.predictionsCsv], `${stem}_plp_test_predictions.csv`, { type: 'text/csv' }),
      handoffFile: null,
      viewable: false,
    },
  }),
});
