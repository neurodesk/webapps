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
  tableLabel: 'Vocabulary audit findings',
  toolbar: createViewerToolbar(omopToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  extraArtifacts: ({ result, stem }) => {
    const out = {};
    const remap = result.artifacts?.find(a => a.name === 'vocab_replacement_map.csv');
    if (remap) {
      out.remapCsv = {
        description: 'Standard replacement mapping (CSV)',
        file: new File([remap.content], `${stem}_replacement_map.csv`, { type: 'text/csv' }),
        viewable: false,
      };
    }
    const upgradedArts = (result.artifacts ?? []).filter(a => a.name.startsWith('upgraded_') && a.name.endsWith('.json'));
    upgradedArts.forEach((upgraded, idx) => {
      const key = idx === 0 ? 'upgradedJson' : `upgradedJson_${idx + 1}`;
      out[key] = {
        role: 'upgradedJson',
        description: upgraded.label ?? 'Upgraded Concept Set (JSON)',
        file: new File([upgraded.content], `${stem}_${upgraded.name}`, { type: 'application/json' }),
        viewable: false,
      };
    });
    return out;
  },
});
