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
  tableLabel: 'FHIR → OMOP mapping audit',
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
