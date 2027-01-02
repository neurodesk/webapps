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
  tableLabel: 'Oncology regimen episodes',
  extraArtifacts: ({ result, stem }) => {
    if (!result.episodeZipBytes) return {};
    return {
      episodeZip: {
        description: 'OMOP CDM v5.4 episode & episode_event tables (ZIP)',
        file: new File([result.episodeZipBytes], `${stem}_omop_episodes_v5.4.zip`, { type: 'application/zip' }),
        viewable: false,
      },
    };
  },
});
