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
    group: { kind: 'any', prefer: ['group', 'subject'] },
    x: { kind: 'number', prefer: ['x', 'visit'] },
    y: { kind: 'number', prefer: ['y', 'distance_mm'] },
  },
  syncControls({ parameters }) {
    const paired = parameters.method === 'Paired t' || parameters.method === 'Wilcoxon';
    byId('y').closest('.nd-field').hidden = !paired;
    byId('group').closest('.nd-field').hidden = paired;
  },
  validate({ parameters, source }) {
    const columns = source?.columns ?? [];
    const { method, group, x, y } = parameters;
    const paired = method === 'Paired t' || method === 'Wilcoxon';
    if (paired) {
      if (x === y) {
        throw fieldError('y', 'Choose two different measurement columns.');
      }
      return;
    }
    if (x === group) {
      throw fieldError('x', 'Choose distinct group and measurement columns.');
    }
    const groupCol = columns.find(column => column.name === group);
    const xCol = columns.find(column => column.name === x);
    if (groupCol && (groupCol.distinct < 2 || (groupCol.distinct !== 2 && (xCol?.missing ?? 0) === 0))) {
      throw fieldError('group', 'Choose a column with exactly two groups.');
    }
  },
  tableLabel: 'Results',
  toolbar: createViewerToolbar(tableToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
});
