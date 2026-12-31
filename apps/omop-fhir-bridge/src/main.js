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
  tableLabel: 'FHIR → OMOP mapping audit',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  extraArtifacts: ({ result, stem }) => ({
    omopZip: {
      description: 'Converted OMOP CDM v5.4 archive (ZIP)',
      file: new File([result.omopZipBytes], `${stem}_omop_v5.4.zip`, { type: 'application/zip' }),
      viewable: false,
    },
    unmappedCsv: {
      description: 'Unmapped FHIR codes worklist (CSV)',
      file: new File([result.unmappedCsv], `${stem}_unmapped_fhir_codes.csv`, { type: 'text/csv' }),
      viewable: false,
    },
  }),
});
