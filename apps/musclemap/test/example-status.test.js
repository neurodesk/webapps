import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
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

const tick = () => new Promise((resolve) => setImmediate(resolve));

function createInferenceLifecycleHarness() {
  const harness = createFooterHarness();
  const appSrc = readFileSync(new URL('../web/js/musclemap-app.js', import.meta.url), 'utf8');
  const start = appSrc.indexOf('  // ==================== Inference ====================');
  const end = appSrc.indexOf('\n  // ==================== Results ====================', start);
  assert.ok(start >= 0 && end > start, 'Missing Inference section in musclemap-app.js');
  const inferenceMethods = appSrc.slice(start, end);

  const model = {
    name: 'wholebody',
    labelSpaceId: 'wholebody-v1',
    numClasses: 3,
    labelSpace: { labels: [] },
    source: { doi: '10.0000/test' },
  };
  const context = vm.createContext({
    document: harness.document,
    Option: harness.document.defaultView.Option,
    File,
    Date,
    Set,
    Map,
    parseFloat,
    parseInt,
    cancelActiveOperation,
    Config: {
      MODELS: [model],
      MODEL_RELEASES: [model],
      INFERENCE_DEFAULTS: {
        overlap: 0.5,
        chunkSize: 'auto',
        sourceChunkSize: 'full',
        imfMetrics: { method: 'gmm', components: 2 },
      },
    },
    getLabelsForLabelSpace: () => [],
    getLabelsForModel: () => [],
    generateNiivueColormap: () => ({}),
    findEditTarget: async ({ file }) => file,
  });

  const app = vm.runInContext(`new class { ${inferenceMethods} }`, context);
  const runCalls = [];
  const metricsCalls = [];
  const consolidateCalls = [];
  const logs = [];
  let running = false;
  let currentEntries = [];
  let currentResultFile = null;

  Object.assign(app, {
    progress: harness.progress,
    segmentationResults: [],
    uploadedDerivedFiles: new Map(),
    activeSegmentationId: null,
    _pendingMetrics: null,
    _metricsSourceId: null,
    _detectedLabels: null,
    _lastDetectedLabelIndices: [],
    _imfUserMode: null,
    _lastImfAvailability: { hasAnatomical: false, hasDixon: false },
    _suppressIntermediateResults: false,
    _activeWorkerTask: null,
    _workerBusy: false,
    _inferenceOpCounter: 0,
    _activeInferenceOpId: null,
    _exampleLoading: false,
    exampleSelector: {
      dataset: { exampleState: 'idle' },
      setDisabled(disabled) { this.disabled = disabled; },
      cancel() {},
    },
    maskEditor: { cancel: async () => {} },
    muscleLegend: { hide() {} },
    metricsSummary: { hide() {} },
    isViewerAvailable: () => false,
    disableAllResultTabs() {},
    refreshResultsPanel() {},
    showSegmentationSource: async () => {},
    updateOutput: (msg) => logs.push(msg),
    onInferenceError: (msg) => {
      app.syncRunButtonState();
      if (msg === 'Cancelled') return;
      app.setStatusError(true);
      app.progress.end(`Error: ${msg}`, { success: false });
    },
    fileIOController: {
      getEntries: () => currentEntries,
      getSegmentEntries: () => currentEntries.filter((e) => e.runSegmentation),
      getSegmentationEntries: () => currentEntries.filter((e) => e.role === 'segmentation'),
      getEntriesByRole: (role) => currentEntries.filter((e) => e.role === role),
      getPrimaryImageEntry: () => currentEntries[0] || null,
    },
    inferenceExecutor: {
      isRunning: () => running,
      clearResults() {},
      cancel() { running = false; },
      getResult: (key) => (key === 'segmentation' ? currentResultFile : null),
      async run(cfg) {
        running = true;
        runCalls.push(cfg);
        currentResultFile = {
          file: new File([new Uint8Array([1, 2, 3, 4])], 'seg.nii'),
          provenance: { labelSpaceId: model.labelSpaceId, encoding: 'official' },
        };
        running = false;
      },
      async calculateMetrics(payload) {
        running = true;
        metricsCalls.push(payload);
        running = false;
      },
      async consolidateSegmentations(payload) {
        running = true;
        consolidateCalls.push(payload);
        currentResultFile = {
          file: new File([new Uint8Array([5, 6, 7, 8])], 'consolidated.nii'),
          provenance: { labelSpaceId: model.labelSpaceId, encoding: 'official' },
        };
        running = false;
      },
    },
  });

  return {
    ...harness,
    app,
    model,
    runCalls,
    metricsCalls,
    consolidateCalls,
    logs,
    setEntries(entries) {
      currentEntries = entries;
    },
  };
}

test('an example download blocks both the run button and automated segmentation until it finishes', async (t) => {
  const { document, app, runCalls, setEntries, cleanup } = createInferenceLifecycleHarness();
  t.after(cleanup);
  setEntries([{
    id: 'scan',
    role: 'anatomical',
    runSegmentation: true,
    file: new File([Uint8Array.of(1, 2, 3)], 'scan.nii.gz'),
  }]);
  const run = document.getElementById('runSegmentation');
  app.syncRunButtonState();
  assert.equal(run.disabled, false);

  app.exampleSelector.dataset.exampleState = 'loading';
  app.syncRunButtonState();
  assert.equal(run.disabled, true);
  await assert.rejects(app.runSegmentation({ throwOnError: true }), /example download/);
  assert.equal(runCalls.length, 0);

  app.exampleSelector.dataset.exampleState = 'ready';
  app.syncRunButtonState();
  assert.equal(run.disabled, false);
  await app.runSegmentation({ throwOnError: true });
  assert.equal(runCalls.length, 1);
});

test('inference protects the current scans from new and already downloading examples', async (t) => {
  const dom = new JSDOM('<main class="app-container"><div class="section-content"><input id="fileInput"></div></main>', {
    url: 'https://example.test/musclemap/',
  });
  const { window, document } = globalThis;
  t.after(() => {
    globalThis.window = window;
    globalThis.document = document;
    dom.window.close();
  });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  dom.window.app = {}; // Prevent automatic startup of the WebGL viewer.
  const example = { id: 'scan', label: 'Scan', files: [{ name: 'example.nii' }] };
  t.mock.method(globalThis, 'fetch', async () => Response.json([example]));
  const { MuscleMapApp } = await import('../web/js/musclemap-app.js');
  const app = Object.create(MuscleMapApp.prototype);
  app.resetForInputReplacement = t.mock.fn();
  app.fileIOController = { addFiles: t.mock.fn() };
  await app.setupExamples();

  const download = Promise.withResolvers();
  const fetchFiles = t.mock.fn(() => download.promise);
  const load = () => app.exampleSelector.onLoad(example, { fetchFiles, assertCurrent() {} });
  const pending = load();
  app.beginInferenceOperation('segmentation');
  const retry = load();
  download.resolve([new File(['example'], 'example.nii')]);
  await Promise.all([
    assert.rejects(pending, /Processing became active/),
    assert.rejects(retry, /Wait for processing/),
  ]);
  assert.equal(fetchFiles.mock.calls.length, 1);
  assert.equal(app.resetForInputReplacement.mock.calls.length, 0);
  assert.equal(app.fileIOController.addFiles.mock.calls.length, 0);
});

test('cancelling during deferred file read prevents stale runSegmentation from launching worker or clearing a newer run lock', async () => {
  const { document, progress, app, runCalls, setEntries, cleanup } = createInferenceLifecycleHarness();
  try {
    const read1 = Promise.withResolvers();
    const read2 = Promise.withResolvers();
    const buf1 = new Uint8Array([11, 22, 33]).buffer;
    const buf2 = new Uint8Array([44, 55, 66]).buffer;

    const entry1 = {
      id: 'e1',
      role: 'anatomical',
      runSegmentation: true,
      file: { name: 'scan1.nii.gz', arrayBuffer: () => read1.promise },
    };
    const entry2 = {
      id: 'e2',
      role: 'anatomical',
      runSegmentation: true,
      file: { name: 'scan2.nii.gz', arrayBuffer: () => read2.promise },
    };

    // Start operation 1; it suspends on entry1.file.arrayBuffer() before launching the worker
    setEntries([entry1]);
    const op1Promise = app.runSegmentation();
    await tick();
    assert.equal(app.isWorkerBusy(), true);
    assert.equal(app.exampleSelector.disabled, true);
    assert.equal(runCalls.length, 0);
    assert.equal(document.getElementById('cancelButton').hidden, false);

    // Cancel while file reading is still pending
    app.cancelSegmentation();
    assert.equal(app.isWorkerBusy(), false);
    assert.equal(app.exampleSelector.disabled, false);
    assert.equal(document.getElementById('statusText').textContent, 'Cancelled');
    assert.equal(document.getElementById('cancelButton').hidden, true);

    // Immediately launch operation 2 with a different input before read1 resolves
    setEntries([entry2]);
    const op2Promise = app.runSegmentation();
    await tick();
    assert.equal(app.isWorkerBusy(), true);
    assert.equal(progress.isRunActive(), true);
    assert.equal(runCalls.length, 0);

    // Now resolve stale read1: operation 1 must abort cleanly without invoking worker or unlocking op 2
    read1.resolve(buf1);
    await op1Promise;
    await tick();
    assert.equal(runCalls.length, 0, 'cancelled op 1 must not launch inference after read resolves');
    assert.equal(app.isWorkerBusy(), true, 'cancelled op 1 finally must not clear op 2 lock');
    assert.equal(app.exampleSelector.disabled, true);
    assert.equal(progress.isRunActive(), true, 'cancelled op 1 must not mutate op 2 progress');
    assert.equal(app.segmentationResults.length, 0);

    // Complete operation 2 and verify only scan2 ran and published results
    read2.resolve(buf2);
    const results = await op2Promise;
    assert.equal(app.exampleSelector.disabled, false);
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].inputData, buf2);
    assert.equal(results.length, 1);
    assert.equal(results[0].label, 'scan2.nii.gz segmentation');
    assert.equal(app.segmentationResults.length, 1);
    assert.equal(document.getElementById('statusText').textContent, 'Complete');
    assert.equal(app.isWorkerBusy(), false);
  } finally {
    cleanup();
  }
});

test('cancelling during deferred input reading prevents stale calculateMetrics and consolidateSegmentations from invoking worker', async () => {
  const { app, model, metricsCalls, consolidateCalls, cleanup } = createInferenceLifecycleHarness();
  try {
    const metricsRead = Promise.withResolvers();
    const consRead = Promise.withResolvers();
    app.segmentationResults = [
      {
        id: 'seg-1',
        type: 'generated',
        label: 'seg 1',
        file: { name: 'seg1.nii', arrayBuffer: () => metricsRead.promise },
        labelSpaceId: model.labelSpaceId,
        labelEncoding: 'official',
        labelSpace: model.labelSpace,
      },
      {
        id: 'seg-2',
        type: 'generated',
        label: 'seg 2',
        file: { name: 'seg2.nii', arrayBuffer: () => consRead.promise },
        labelSpaceId: model.labelSpaceId,
        labelEncoding: 'official',
        labelSpace: model.labelSpace,
      },
    ];
    app.syncPostprocessingControls();

    // 1. Cancel calculateMetrics while reading segmentation buffer
    const metricsOp = app.calculateMetrics();
    await tick();
    assert.equal(app.isWorkerBusy(), true);
    app.cancelSegmentation();
    assert.equal(app.isWorkerBusy(), false);
    metricsRead.resolve(new Uint8Array([1, 2]).buffer);
    await metricsOp;
    assert.equal(metricsCalls.length, 0, 'cancelled calculateMetrics must not launch worker');

    // 2. Cancel consolidateSegmentations while awaiting Promise.all(createSegmentationInput)
    const consOp = app.consolidateSegmentations();
    await tick();
    assert.equal(app.isWorkerBusy(), true);
    app.cancelSegmentation();
    assert.equal(app.isWorkerBusy(), false);
    consRead.resolve(new Uint8Array([3, 4]).buffer);
    await consOp;
    assert.equal(consolidateCalls.length, 0, 'cancelled consolidateSegmentations must not launch worker');
  } finally {
    cleanup();
  }
});
