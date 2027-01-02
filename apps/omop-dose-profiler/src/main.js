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
  tableLabel: 'Drug dose & exposure profile',
  extraArtifacts: ({ result, stem }) => {
    const out = {};
    const tiers = result.artifacts?.find(a => a.name === 'dose_tier_distribution.csv');
    if (tiers) {
      out.doseTiersCsv = {
        description: 'Dose-tier distribution (CSV)',
        file: new File([tiers.content], `${stem}_dose_tiers.csv`, { type: 'text/csv' }),
        viewable: false,
      };
    }
    return out;
  },
});
