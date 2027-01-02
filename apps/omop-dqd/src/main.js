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
  tableLabel: 'Data quality checks',
  extraArtifacts: ({ result, stem }) => ({
    dqd: {
      description: 'DQD Report (JSON)',
      file: new File([JSON.stringify(result.dqdJson, null, 2)], `${stem}_dqd.json`, { type: 'application/json' }),
      viewable: false,
    },
  }),
});
