import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { gridOf, looksLikeCt, probeWebGpu } from '../src/logic.js';

const source = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');

function extractBlock(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Missing expected block ${startMarker}..${endMarker}`);
  return source.slice(start, end);
}

function setupLoadHarness({ hasAdapter = true, loadVolumesImpl } = {}) {
  const dom = new JSDOM(`
    <p id="emptyState"></p>
    <span id="imageLabel"></span>
    <p id="viewerError" hidden></p>
    <p id="fileInfo" hidden></p>
    <input id="ct" type="checkbox">
    <button id="processButton" disabled></button>
    <span id="statusText"></span>
  `);
  const doc = dom.window.document;
  const statuses = [];
  const runEvents = [];
  let activeRun = null;

  const makeRun = () => {
    const controller = new AbortController();
    const run = {
      terminal: false,
      get current() { return activeRun === run && !run.terminal && !controller.signal.aborted; },
      signal: controller.signal,
      ready(message) {
        if (!run.current) return false;
        run.terminal = true;
        runEvents.push({ state: 'ready', message });
        return true;
      },
      fail(error) {
        if (!run.current) return false;
        run.terminal = true;
        controller.abort();
        runEvents.push({ state: 'failed', message: error?.message ?? String(error) });
        return true;
      },
      abort() {
        run.terminal = true;
        controller.abort();
      },
    };
    activeRun = run;
    return run;
  };

  let removeAllVolumesCalls = 0;
  const nv = {
    async loadVolumes(volumes) {
      if (loadVolumesImpl) return loadVolumesImpl(volumes);
    },
    async removeAllVolumes() {
      removeAllVolumesCalls += 1;
    },
  };

  const context = vm.createContext({
    AbortController,
    DOMException,
    Promise,
    $: (id) => doc.getElementById(id),
    NO_WEBGPU_MESSAGE: 'No WebGPU',
    probeWebGpu: async () => hasAdapter,
    readNifti: async () => ({
      data: new Float32Array([0, 10, 20]),
      dims: [8, 8, 8],
      header: { affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] },
    }),
    gridOf,
    looksLikeCt,
    subjectFromSidecar: () => ({}),
    fieldStrengthFromSidecar: () => null,
    setSubject: () => {},
    setFieldStrength: () => {},
    progressManager: { reset() {} },
    viewer: nv,
    ensureViewer: async () => nv,
    applyLabelColormap: async () => {},
    freesurferLut: {},
    TISSUES: ['gm', 'wm', 'csf'],
    TISSUE_NAMES: { gm: 'GM', wm: 'WM', csf: 'CSF' },
    provenance: null,
    source: null,
    sourceGrid: null,
    labels: null,
    tissues: null,
    busy: false,
    operation: null,
    viewRevision: 0,
    displayedStage: null,
    runs: {
      snapshot: () => ({ state: runEvents.at(-1)?.state ?? 'idle' }),
      fail: (message) => runEvents.push({ state: 'failed', message }),
    },
    status: (message, error = false) => {
      statuses.push({ message, error });
      doc.getElementById('statusText').textContent = message;
    },
    beginImport: async () => {
      const run = makeRun();
      context.operation = run;
      context.source = null;
      context.viewRevision += 1;
      context.setBusy(true);
      return run;
    },
    cancel: () => {
      if (!activeRun || activeRun.terminal) return;
      activeRun.abort();
      context.operation = null;
      context.viewRevision += 1;
      context.setBusy(false);
      context.status('Processing cancelled. Your original image is unchanged.');
    },
  });

  const webgpuBlock = extractBlock('let webgpu = null;', 'let source,');
  const stackAndShowBlock = extractBlock('function stack(stage) {', 'async function view(stage) {');
  const loadBlock = extractBlock('async function load(file, signal, existingRun, sidecar = null) {', 'async function importImages(filesPromise) {');
  const setBusyShim = `
    function setBusy(value) {
      busy = value;
      $('processButton').disabled = value || !source || !webgpu;
    }
  `;
  vm.runInContext(`${webgpuBlock}\n${setBusyShim}\n${stackAndShowBlock}\n${loadBlock}`, context);
  return { context, doc, statuses, runEvents, getRemoveAllVolumesCalls: () => removeAllVolumesCalls };
}

test('probeWebGpu checks requestAdapter asynchronously instead of trusting navigator.gpu truthiness', async () => {
  assert.equal(await probeWebGpu(undefined), false);
  assert.equal(await probeWebGpu({}), false);
  assert.equal(await probeWebGpu({ requestAdapter: async () => null }), false);
  assert.equal(await probeWebGpu({
    requestAdapter: async () => { throw new Error('GPU disabled'); },
  }), false);

  let receivedOptions = null;
  const available = await probeWebGpu({
    requestAdapter: async (options) => {
      receivedOptions = options;
      return { limits: { maxBufferSize: 1024 } };
    },
  });
  assert.equal(available, true);
  assert.deepEqual(receivedOptions, { powerPreference: 'high-performance' });
});

test('load awaits NiiVue show() before announcing ready so the viewer is never blank when ready fires', async () => {
  let resolveViewer;
  let notifyViewerStarted;
  const viewerStarted = new Promise((resolve) => { notifyViewerStarted = resolve; });
  const { context, doc, statuses, runEvents, getRemoveAllVolumesCalls } = setupLoadHarness({
    hasAdapter: true,
    loadVolumesImpl: () => {
      notifyViewerStarted();
      return new Promise((resolve) => { resolveViewer = resolve; });
    },
  });

  const file = new File([new Uint8Array([1, 2, 3])], 'T1_head.nii.gz');
  const loading = context.load(file);

  await viewerStarted;
  assert.ok(resolveViewer, 'nv.loadVolumes must have been called');
  assert.deepEqual(runEvents, [], 'run.ready must not fire while NiiVue is still loading the volume');
  assert.equal(doc.getElementById('processButton').disabled, true);

  resolveViewer();
  assert.equal(await loading, true);
  assert.deepEqual(runEvents, [{ state: 'ready', message: 'Image loaded · ready to segment' }]);
  assert.equal(context.displayedStage, 'original');
  assert.equal(statuses.at(-1).message, 'Image loaded · ready to segment');
  assert.equal(doc.getElementById('processButton').disabled, false);
});

test('load reports WebGPU unavailable and keeps Segment brain disabled when requestAdapter returns null', async () => {
  const { context, doc, statuses, runEvents, getRemoveAllVolumesCalls } = setupLoadHarness({ hasAdapter: false });
  const file = new File([new Uint8Array([1, 2, 3])], 'T1_head.nii.gz');

  assert.equal(await context.load(file), true);
  assert.equal(context.displayedStage, 'original');
  assert.deepEqual(runEvents, [{ state: 'failed', message: 'Image loaded · this browser cannot run SynthSeg' }]);
  assert.deepEqual(statuses.at(-1), {
    message: 'Image loaded · this browser cannot run SynthSeg',
    error: true,
  });
  assert.equal(doc.getElementById('processButton').disabled, true);
});

test('cancelling a load while show() is in flight does not publish ready or leave a stale source', async () => {
  let resolveViewer;
  let notifyViewerStarted;
  const viewerStarted = new Promise((resolve) => { notifyViewerStarted = resolve; });
  const { context, doc, statuses, runEvents, getRemoveAllVolumesCalls } = setupLoadHarness({
    hasAdapter: true,
    loadVolumesImpl: () => {
      notifyViewerStarted();
      return new Promise((resolve) => { resolveViewer = resolve; });
    },
  });

  const file = new File([new Uint8Array([1, 2, 3])], 'T1_head.nii.gz');
  const loading = context.load(file);

  await viewerStarted;
  assert.ok(resolveViewer);
  context.cancel();
  resolveViewer();

  assert.equal(await loading, false);
  assert.deepEqual(runEvents, []);
  assert.equal(context.source, null);
  assert.equal(context.displayedStage, null);
  assert.equal(getRemoveAllVolumesCalls(), 1);
  assert.equal(doc.getElementById('processButton').disabled, true);
  assert.equal(statuses.at(-1).message, 'Processing cancelled. Your original image is unchanged.');
});
