import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountTableWorkspace } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountTableWorkspace({
  contract, examples, workerUrl, version: pkg.version,
  selectors: {
    source: { kind: 'any', prefer: ['source', 'from', 'src', 'node1', 'node_1', 'origin', 'u'], preferOverlap: true },
    destination: { kind: 'any', prefer: ['destination', 'target', 'to', 'dest', 'dst', 'node2', 'node_2', 'v'], overlapWith: 'source' },
  },
  tableLabel: 'Results',
});
