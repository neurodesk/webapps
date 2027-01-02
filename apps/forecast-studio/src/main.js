import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountTableWorkspace } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

const byId = id => document.getElementById(id);

mountTableWorkspace({
  contract, examples, workerUrl, version: pkg.version,
  selectors: {
    column: { kind: 'number', prefer: ['value', 'x', 'distance_mm', 'amplitude'] },
  },
  syncControls({ parameters }) {
    const holt = parameters.method === 'Holt';
    for (const id of ['p', 'd', 'q']) {
      byId(id).closest('.nd-field').hidden = holt;
    }
  },
  tableLabel: 'Results',
});
