import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { ProgressManager } from '../../../packages/components/src/ui/ProgressManager.js';
import { applyExampleStatus, cancelActiveOperation } from '../web/js/app/example-status.js';

function createFooterHarness() {
  const dom = new JSDOM(`<!doctype html><body>
    <button id="runSegmentation" disabled>Run Segmentation</button>
    <button id="consolidateSegmentations" disabled>Consolidate</button>
    <button id="calculateMetrics" disabled>Calculate Metrics</button>
    <select id="metricsSegmentationSelect"></select>
    <footer id="status">
      <span id="statusText" class="nd-status-text">Drag and drop files</span>
      <span id="elapsed"></span>
      <progress id="progress" max="1" value="0"></progress>
      <button id="cancelButton" hidden>×</button>
    </footer>
  </body>`);
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  const progress = new ProgressManager({
    progressBarId: 'progress',
    statusTextId: 'statusText',
    elapsedId: 'elapsed',
    cancelId: 'cancelButton',
  });
  return {
    document: dom.window.document,
    progress,
    cleanup() {
      progress.stopTimer(true);
      globalThis.document = prevDoc;
    },
  };
}

test('applyExampleStatus drives footer#status across loading, retry, ready, cancel, and error', () => {
  const { document, progress, cleanup } = createFooterHarness();
  const logs = [];
  const log = (msg) => logs.push(msg);
  try {
    const statusText = document.getElementById('statusText');
    const bar = document.getElementById('progress');
    const cancel = document.getElementById('cancelButton');

    // Initial HTML idle message
    assert.equal(statusText.textContent, 'Drag and drop files');

    // Loading starts indeterminate progress and enables footer cancel
    applyExampleStatus({ progress, log, detail: { state: 'loading', message: 'Loading Whole-body MRI…' } });
    assert.equal(statusText.textContent, 'Loading Whole-body MRI…');
    assert.equal(statusText.classList.contains('error'), false);
    assert.equal(bar.hasAttribute('value'), false);
    assert.equal(cancel.hidden, false);

    // Retry while active updates status text without clearing running state
    applyExampleStatus({ progress, log, detail: { state: 'loading', message: 'Retrying in 2 s…' } });
    assert.equal(statusText.textContent, 'Retrying in 2 s…');
    assert.equal(cancel.hidden, false);

    // Completion updates footer status text (never stuck on "Drag and drop files") and hides cancel
    applyExampleStatus({ progress, log, detail: { state: 'ready', message: 'Whole-body MRI loaded.' } });
    assert.equal(statusText.textContent, 'Whole-body MRI loaded.');
    assert.equal(statusText.classList.contains('error'), false);
    assert.equal(bar.value, 1);
    assert.equal(cancel.hidden, true);

    // Cancellation resets progress and clears error state
    applyExampleStatus({ progress, log, detail: { state: 'loading', message: 'Loading Whole-body MRI…' } });
    applyExampleStatus({ progress, log, detail: { state: 'cancelled', message: 'Example loading cancelled.' } });
    assert.equal(statusText.textContent, 'Example loading cancelled.');
    assert.equal(statusText.classList.contains('error'), false);
    assert.equal(bar.value, 0);
    assert.equal(cancel.hidden, true);

    // Error stops progress, hides cancel, and highlights error state in footer
    applyExampleStatus({ progress, log, detail: { state: 'loading', message: 'Loading Whole-body MRI…' } });
    applyExampleStatus({ progress, log, detail: { state: 'error', message: 'Could not download scan.', error: true } });
    assert.equal(statusText.textContent, 'Could not download scan.');
    assert.equal(statusText.classList.contains('error'), true);
    assert.equal(bar.value, 0);
    assert.equal(cancel.hidden, true);

    assert.equal(logs.length, 7);
  } finally {
    cleanup();
  }
});

test('applyExampleStatus never ends, resets, or overwrites ProgressManager while inference is active', () => {
  const { document, progress, cleanup } = createFooterHarness();
  const logs = [];
  const log = (msg) => logs.push(msg);
  try {
    const statusText = document.getElementById('statusText');
    const bar = document.getElementById('progress');
    const cancel = document.getElementById('cancelButton');

    // Inference owns footer#status at 45% progress with visible cancel
    progress.begin('Segmenting scan…', { cancellable: true });
    progress.setProgress(0.45, 'Running sliding window 45%');
    assert.equal(progress.isRunActive(), true);
    assert.equal(cancel.hidden, false);

    // Every example lifecycle transition is ignored by ProgressManager while inference is active
    for (const detail of [
      { state: 'loading', message: 'Loading example…' },
      { state: 'ready', message: 'Example loaded.' },
      { state: 'cancelled', message: 'Example loading cancelled.' },
      { state: 'error', message: 'Example failed.', error: true },
    ]) {
      applyExampleStatus({ progress, log, detail, isInferenceActive: true });
      assert.equal(statusText.textContent, 'Running sliding window 45%');
      assert.equal(statusText.classList.contains('error'), false);
      assert.ok(Math.abs(bar.value - 0.45) < 1e-6);
      assert.equal(progress.isRunActive(), true);
      assert.equal(cancel.hidden, false);
    }
    assert.equal(logs.length, 4);
  } finally {
    cleanup();
  }
});

test('cancelActiveOperation routes #cancelButton to the active owner without leaving inference running', () => {
  const events = [];

  // 1. Example loading only -> cancels example without touching inference
  const ownerExample = cancelActiveOperation({
    isInferenceActive: false,
    isExampleLoading: true,
    cancelExample: () => events.push('cancel-example'),
    cancelInference: () => events.push('cancel-inference'),
  });
  assert.equal(ownerExample, 'example');
  assert.deepEqual(events, ['cancel-example']);

  // 2. Inference active only -> cancels inference without touching example
  events.length = 0;
  const ownerInference = cancelActiveOperation({
    isInferenceActive: true,
    isExampleLoading: false,
    cancelExample: () => events.push('cancel-example'),
    cancelInference: () => events.push('cancel-inference'),
  });
  assert.equal(ownerInference, 'inference');
  assert.deepEqual(events, ['cancel-inference']);

  // 3. Defensive overlap (both active) -> aborts example first, then cancels inference so inference is never left running
  events.length = 0;
  const ownerBoth = cancelActiveOperation({
    isInferenceActive: true,
    isExampleLoading: true,
    cancelExample: () => events.push('cancel-example'),
    cancelInference: () => events.push('cancel-inference'),
  });
  assert.equal(ownerBoth, 'inference');
  assert.deepEqual(events, ['cancel-example', 'cancel-inference']);
});

test('MuscleMap enforces mutual exclusion between example loading and inference controls', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="statusText"[^>]*>Drag and drop files</);

  const css = readFileSync(new URL('../web/css/styles.css', import.meta.url), 'utf8');
  assert.match(css, /nd-example-selector\[data-neurodesk-examples\]\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto;/);
  assert.match(css, /nd-example-selector\[data-neurodesk-examples\]\s*>\s*label\s*\{[^}]*display:\s*contents;/);

  const appSrc = readFileSync(new URL('../web/js/musclemap-app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /this\.exampleSelector\?\.setDisabled\(this\._workerBusy\)/);
  assert.match(appSrc, /isInferenceActive:\s*this\.isWorkerBusy\(\)/);
  assert.match(appSrc, /cancelActiveOperation\(\{/);
  assert.match(appSrc, /if\s*\(this\.isWorkerBusy\(\)\)\s*\{\s*throw new Error/);
  assert.match(appSrc, /if\s*\(this\.isActionLocked\(\)\)\s*\{/);
});
