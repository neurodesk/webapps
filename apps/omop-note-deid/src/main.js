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
  tableLabel: 'Clinical note PHI audit',
  extraArtifacts: ({ result, stem }) => (
    result.scrubbedCsv
      ? {
          scrubbedNotes: {
            description: 'Scrubbed clinical notes (row-level CSV)',
            file: new File([result.scrubbedCsv], `${stem}_scrubbed_notes.csv`, { type: 'text/csv' }),
            handoffFile: null,
            viewable: false,
          },
        }
      : {}
  ),
});
