import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountTableWorkspace } from '@neurodesk/datascience-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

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
});
