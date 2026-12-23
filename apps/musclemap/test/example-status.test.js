import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { ProgressManager } from '../../../packages/components/src/ui/ProgressManager.js';
import { applyExampleStatus } from '../web/js/app/example-status.js';

function createFooterHarness() {
  const dom = new JSDOM(`<!doctype html><body>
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

test('MuscleMap keeps idle footer text and places example info icon inline beside dropdown', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="statusText"[^>]*>Drag and drop files</);

  const css = readFileSync(new URL('../web/css/styles.css', import.meta.url), 'utf8');
  assert.match(css, /nd-example-selector\[data-neurodesk-examples\]\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto;/);
  assert.match(css, /nd-example-selector\[data-neurodesk-examples\]\s*>\s*label\s*\{[^}]*display:\s*contents;/);
});
