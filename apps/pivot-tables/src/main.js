import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountTableWorkspace } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountTableWorkspace({
  contract, examples, workerUrl, version: pkg.version,
  selectors: {
    group: { kind: 'any', prefer: ['group', 'subject'] },
    across: { kind: 'any', prefer: ['outcome', 'visit'] },
    column: { kind: 'any', prefer: ['value', 'x', 'distance_mm', 'amplitude'], preferNumeric: true },
  },
  tableLabel: 'Results',
  plot: false,
});
