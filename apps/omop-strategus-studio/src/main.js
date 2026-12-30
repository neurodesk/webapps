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
  tableLabel: 'OHDSI Strategus module governance audit',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  extraArtifacts: ({ result, stem }) => ({
    strategusJson: {
      description: 'Governed OHDSI Strategus AnalysisSpecification (JSON)',
      file: new File([result.strategusJson], result.specFilename ?? `${stem}_governed_strategus.json`, { type: 'application/json' }),
      handoffFile: null,
      viewable: false,
    },
    rScript: {
      description: 'Reproducible Strategus::execute() R runner script',
      file: new File([result.rScript], `${stem}_execute_strategus.R`, { type: 'text/plain' }),
      handoffFile: null,
      viewable: false,
    },
  }),
});
