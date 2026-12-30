import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog } from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { mountOmopWorkspace, omopToolbar } from '@neurodesk/omop-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: contract.title,
  controlsContract: { privacy: '#privacyBtn' },
});

mountOmopWorkspace({
  contract,
  examples,
  workerUrl,
  version: pkg.version,
  tableLabel: 'Model predictor coefficients',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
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
