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
    first: { kind: 'any', prefer: ['x'] },
    second: { kind: 'any', prefer: ['y'] },
  },
  syncControls({ parameters, source }) {
    const columns = source?.columns ?? [];
    const alpha = parameters.method === 'Cronbach alpha';
    byId('first').closest('.nd-field').hidden = alpha;
    byId('second').closest('.nd-field').hidden = alpha;
    const section = byId('featuresSection');
    section.hidden = !alpha;
    const hasNumeric = columns.some(column => column.numeric);
    if (alpha && !hasNumeric) {
      section.open = true;
      if (columns.length > 0) {
        const hint = document.createElement('p');
        hint.className = 'nd-hint';
        hint.textContent = 'This table has no numeric columns.';
        byId('features').replaceChildren(hint);
      } else {
        byId('features').replaceChildren();
      }
      byId('selectAll').disabled = true;
      byId('clearAll').disabled = true;
    } else {
      byId('selectAll').disabled = !hasNumeric;
      byId('clearAll').disabled = !hasNumeric;
    }
  },
  validate({ parameters, source }) {
    const columns = source?.columns ?? [];
    const { method, first, second, features } = parameters;
    if (method === 'Cronbach alpha') {
      if (features.length < 2) {
        throw validationError('features', 'Select at least two numeric items for Cronbach alpha.');
      }
      return;
    }
    if (first === second) {
      throw validationError('second', 'Choose two different rating columns.');
    }
    if (method === 'ICC') {
      if (!columns.find(column => column.name === first)?.numeric) {
        throw validationError('first', 'Choose numeric rating columns for ICC.');
      }
      if (!columns.find(column => column.name === second)?.numeric) {
        throw validationError('second', 'Choose numeric rating columns for ICC.');
      }
    }
  },
  tableLabel: 'Results',
  toolbar: createViewerToolbar(tableToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
});
