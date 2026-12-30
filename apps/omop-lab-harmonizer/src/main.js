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
  tableLabel: 'Measurement unit audit',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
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
