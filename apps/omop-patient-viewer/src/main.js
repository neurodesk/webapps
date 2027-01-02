import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountOmopWorkspace } from '@neurodesk/omop-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountOmopWorkspace({
  contract,
  examples,
  workerUrl,
  version: pkg.version,
  tableLabel: 'Chronological patient events',
  redactParameters: ['personId'],
  onPreviewLoaded: preview => {
    const list = document.getElementById('personIdList');
    if (list && Array.isArray(preview.personIds)) {
      list.replaceChildren(...preview.personIds.map(id => new Option(id, id)));
    }
  },
});
