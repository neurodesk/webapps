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
  tableLabel: 'Network pooled results',
  extraArtifacts: ({ result, stem }) => {
    const out = {};
    const sites = result.artifacts?.find(a => a.name === 'network_site_contributions.csv');
    if (sites) {
      out.siteContributionsCsv = {
        description: 'Site weights & LOSO sensitivity (CSV)',
        file: new File([sites.content], `${stem}_site_contributions.csv`, { type: 'text/csv' }),
        viewable: false,
      };
    }
    return out;
  },
});
