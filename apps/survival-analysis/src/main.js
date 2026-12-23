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
      throw fieldError('event', 'Choose distinct columns for time and event.');
    }
    if (cox && (covariate === time || covariate === event)) {
      throw fieldError('covariate', 'Choose a Cox predictor distinct from time and event.');
    }
  },
  tableLabel: 'Results',
  toolbar: createViewerToolbar(tableToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
});
