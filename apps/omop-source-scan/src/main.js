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
  tableLabel: 'Column schema profile',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  extraArtifacts: ({ result, stem }) => ({
    mappingSpec: {
      description: 'Mapping Spec (JSON)',
      file: new File([JSON.stringify(result.mappingSpecJson, null, 2)], `${stem}_mapping.json`, { type: 'application/json' }),
      viewable: false,
    },
    sql: {
      description: 'Starter ETL (SQL)',
      file: new File([result.sql], `${stem}_etl.sql`, { type: 'text/sql' }),
      viewable: false,
    },
  }),
});
