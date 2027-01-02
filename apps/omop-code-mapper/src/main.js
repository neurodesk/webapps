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
  tableLabel: 'Candidate concept mappings',
  extraArtifacts: ({ result, stem }) => ({
    stcm: {
      description: 'Draft source_to_concept_map (CSV)',
      file: new File([result.stcmCsv], `${stem}_source_to_concept_map.csv`, { type: 'text/csv' }),
      viewable: false,
    },
  }),
});
