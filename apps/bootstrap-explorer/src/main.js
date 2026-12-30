import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog } from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { mountTableWorkspace, tableToolbar, validationError } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

const byId = id => document.getElementById(id);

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
    group: { kind: 'any', prefer: ['group', 'subject'] },
  },
  syncControls({ parameters }) {
    byId('group').closest('.nd-field').hidden = parameters.method !== 'Permutation';
  },
  validate({ parameters, source }) {
    if (parameters.method !== 'Permutation') return;
    const { column, group } = parameters;
    if (column === group) {
      throw validationError('group', 'Choose distinct measurement and group columns.');
    }
    const columns = source?.columns ?? [];
    const groupCol = columns.find(item => item.name === group);
    const measCol = columns.find(item => item.name === column);
    const missing = measCol?.missing ?? 0;
    if (groupCol && (groupCol.distinct < 2 || (groupCol.distinct !== 2 && missing === 0) || groupCol.distinct > 2 + missing)) {
      throw validationError('group', 'Choose a column with exactly two groups.');
    }
  },
  tableLabel: 'Results',
  toolbar: createViewerToolbar(tableToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
});
