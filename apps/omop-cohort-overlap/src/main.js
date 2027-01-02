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
  tableLabel: 'UpSet exclusive intersections',
  extraArtifacts: ({ result, stem }) => {
    const out = {};
    const pair = result.artifacts?.find(a => a.name === 'cohort_pairwise_overlap.csv');
    if (pair) {
      out.pairwiseCsv = {
        description: 'Pairwise Jaccard & overlap matrix (CSV)',
        file: new File([pair.content], `${stem}_pairwise_overlap.csv`, { type: 'text/csv' }),
        viewable: false,
      };
    }
    const attr = result.artifacts?.find(a => a.name === 'cohort_attrition_summary.csv');
    if (attr) {
      out.attritionCsv = {
        description: 'Cohort attrition & demographics (CSV)',
        file: new File([attr.content], `${stem}_attrition_summary.csv`, { type: 'text/csv' }),
        viewable: false,
      };
    }
    return out;
  },
});
