import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog, createViewerToolbar } from '@neurodesk/webapp-components/ui';
import { mountTableWorkspace, tableToolbar } from '@neurodesk/datascience-core/workspace';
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

mountTableWorkspace({
  contract, examples, workerUrl, version: pkg.version,
  selectors: {
    column: { kind: 'number', prefer: ['value', 'x', 'distance_mm', 'amplitude'] },
    group: { kind: 'any', prefer: ['group', 'visit'] },
    second: { kind: 'any', prefer: ['outcome', 'subject'] },
  },
  tableLabel: 'Results',
  toolbar: createViewerToolbar(tableToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
});
