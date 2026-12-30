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
  tableLabel: 'Synthesized OMOP CDM table summary',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  extraArtifacts: ({ result, stem }) => {
    const ver = result.details?.targetCdmVersion ?? 'v5.5';
    const zipFile = new File([result.syntheticZipBytes], `${stem}_synthetic_omop_${ver}.zip`, { type: 'application/zip' });
    return {
      syntheticArchive: {
        description: `Synthetic OMOP CDM ${ver} archive (ZIP)`,
        file: zipFile,
        handoffFile: zipFile,
        viewable: false,
      },
      medsTokens: {
        description: 'MEDS v0.3 / ETHOS clinical event token sequences (JSONL)',
        file: new File([result.medsJsonl], `${stem}_meds_token_sequences.jsonl`, { type: 'application/x-ndjson' }),
        handoffFile: null,
        viewable: false,
      },
      tokenVocabulary: {
        description: 'MEDS / ETHOS token vocabulary and frequencies (JSON)',
        file: new File([result.tokenVocabJson], `${stem}_meds_token_vocabulary.json`, { type: 'application/json' }),
        handoffFile: null,
        viewable: false,
      },
    };
  },
});
