import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog, createViewerToolbar } from '@neurodesk/webapp-components/ui';
import { mountTableWorkspace, tableToolbar } from '@neurodesk/datascience-core/workspace';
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

let lastSource = null;

mountTableWorkspace({
  contract, examples, workerUrl, version: pkg.version,
  selectors: {
    target: { kind: 'any', prefer: ['outcome', 'class', 'target', 'label', 'y'] },
  },
  syncControls({ source }) {
    if (source === lastSource) return;
    lastSource = source;
    const constant = new Set(
      source.columns.filter(column => column.numeric && column.distinct <= 1).map(column => column.name),
    );
    if (!constant.size) return;
    const boxes = Array.from(document.querySelectorAll('#features input[type="checkbox"]'));
    if (!boxes.some(box => box.checked && !constant.has(box.value))) return;
    let changed = false;
    for (const box of boxes) {
      if (box.checked && constant.has(box.value)) {
        box.checked = false;
        changed = true;
      }
    }
    if (changed) {
      const checked = boxes.filter(box => box.checked).length;
      document.getElementById('featureCount').textContent = 'Numeric features (' + checked + ' of ' + boxes.length + ')';
    }
  },
  tableLabel: 'Results',
  toolbar: createViewerToolbar(tableToolbar(true)),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
});
