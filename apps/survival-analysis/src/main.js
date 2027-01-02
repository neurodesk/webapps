import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountTableWorkspace, validationError } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

const byId = id => document.getElementById(id);

mountTableWorkspace({
  contract, examples, workerUrl, version: pkg.version,
  selectors: {
    time: { kind: 'number', prefer: ['time'] },
    event: { kind: 'number', prefer: ['event'] },
    covariate: { kind: 'number', prefer: ['x'] },
  },
  syncControls({ parameters }) {
    byId('covariate').closest('.nd-field').hidden = !parameters.cox;
  },
  validate({ parameters }) {
    const { time, event, covariate, cox } = parameters;
    if (time === event) {
      throw validationError('event', 'Choose distinct columns for time and event.');
    }
    if (cox && (covariate === time || covariate === event)) {
      throw validationError('covariate', 'Choose a Cox predictor distinct from time and event.');
    }
  },
  tableLabel: 'Results',
});
