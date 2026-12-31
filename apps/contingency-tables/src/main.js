import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog } from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { mountTableWorkspace, tableToolbar, validationError } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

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
    group: { kind: 'any', prefer: ['group', 'subject'] },
    across: { kind: 'any', prefer: ['outcome', 'visit'] },
  },
  validate({ parameters, source }) {
    const columns = source?.columns ?? [];
    const { group, across, method } = parameters;
    if (group === across) {
      throw validationError('across', 'Choose two distinct categorical columns.');
    }
    if (method === 'Fisher exact') {
      const first = columns.find(column => column.name === group);
      const second = columns.find(column => column.name === across);
      if (first && second) {
        const noMissing = first.missing === 0 && second.missing === 0;
        if (first.distinct < 2 || second.distinct < 2 || (noMissing && (first.distinct !== 2 || second.distinct !== 2))) {
          throw validationError('method', 'Fisher exact requires a two-by-two table.');
        }
      }
    }
  },
  tableLabel: 'Results',
  toolbar: createViewerToolbar(tableToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
});
