import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog, createViewerToolbar } from '@neurodesk/webapp-components/ui';
import { mountTableWorkspace, tableToolbar } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

const byId = id => document.getElementById(id);
const fieldError = (field, message) => Object.assign(new Error(message), { field });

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
  syncControls({ parameters }) {
    byId('second').closest('.nd-field').hidden = parameters.method === 'One-way';
  },
  validate({ parameters }) {
    const { method, column, group, second } = parameters;
    if (column === group) {
      throw fieldError('group', 'Choose distinct measurement and factor columns.');
    }
    if (method !== 'One-way' && (second === column || second === group)) {
      throw fieldError('second', 'Choose a second column distinct from measurement and factor.');
    }
  },
  tableLabel: 'Results',
  toolbar: createViewerToolbar(tableToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
});
