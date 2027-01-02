import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountTableWorkspace } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountTableWorkspace({
  contract, examples, workerUrl, version: pkg.version,
  selectors: {
    group: { kind: 'any', prefer: ['subject', 'id', 'group'] },
    x: { kind: 'number', prefer: ['visit', 'x'] },
    y: { kind: 'number', prefer: ['distance_mm', 'y'] },
  },
  tableLabel: 'Results',
});
