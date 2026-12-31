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
  tableLabel: 'Meta-analysis & empirical calibration',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  onPreviewLoaded: preview => {
    const localSection = document.getElementById('localCdmSection');
    if (localSection) {
      localSection.open = Array.isArray(preview.tableNames) && preview.tableNames.includes('person');
    }
  },
  extraArtifacts: ({ result, stem }) => (
    result.negativeControlsCsv
      ? {
          negativeControls: {
            description: 'Negative-control estimates (CSV)',
            file: new File([result.negativeControlsCsv], `${stem}_negative_controls.csv`, { type: 'text/csv' }),
            viewable: false,
          },
        }
      : {}
  ),
});
