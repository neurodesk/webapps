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
  tableLabel: 'UpSet exclusive intersections',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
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
