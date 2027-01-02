import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountTableWorkspace } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountTableWorkspace({
  contract, examples, workerUrl, version: pkg.version,
  selectors: {
    target: { kind: 'any', prefer: ['outcome', 'class', 'target', 'label', 'y'] },
    score: { kind: 'number', prefer: ['x'] },
  },
  tableLabel: 'Results',
});
