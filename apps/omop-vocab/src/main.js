import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog } from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { mountOmopWorkspace, omopToolbar } from '@neurodesk/omop-core/workspace';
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

mountOmopWorkspace({
  contract,
  examples,
  workerUrl,
  version: pkg.version,
  tableLabel: 'Resolved concepts',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  onPreviewLoaded: preview => {
    const select = document.getElementById('domain');
    if (select && Array.isArray(preview.availableDomains) && preview.availableDomains.length) {
      select.replaceChildren(
        new Option('All domains', 'all'),
        ...preview.availableDomains.map(d => new Option(d, d)),
      );
    }
  },
  extraArtifacts: ({ result, stem }) => ({
    conceptSet: {
      description: 'ATLAS Concept Set (JSON)',
      file: new File([JSON.stringify(result.conceptSetJson, null, 2)], `${stem}_concept_set.json`, { type: 'application/json' }),
      viewable: false,
    },
  }),
});
