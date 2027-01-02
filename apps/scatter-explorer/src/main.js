import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountTableWorkspace } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountTableWorkspace({
  contract, examples, workerUrl, version: pkg.version,
  selectors: {
    x: { kind: 'number', prefer: ['x', 'visit'] },
    y: { kind: 'number', prefer: ['y', 'distance_mm'] },
    group: { kind: 'any', prefer: ['group', 'visit'], allowReuse: true },
  },
  tableLabel: 'Results',
});
