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
  tableLabel: 'Meta-analysis & empirical calibration',
  onPreviewLoaded: preview => {
    const localSection = document.getElementById('localCdmSection');
    if (localSection) {
      localSection.open = Array.isArray(preview.tableNames) && preview.tableNames.includes('person');
    }
  },
  extraArtifacts: ({ result, stem }) => (
    result.negativeControlsCsv
      ? {
          negativeControls: {
            description: 'Negative-control estimates (CSV)',
            file: new File([result.negativeControlsCsv], `${stem}_negative_controls.csv`, { type: 'text/csv' }),
            viewable: false,
          },
        }
      : {}
  ),
});
