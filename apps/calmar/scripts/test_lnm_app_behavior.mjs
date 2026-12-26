#!/usr/bin/env node --no-warnings
// Phase 33 audit follow-up: behavior tests for the orchestrator's
// pipeline-driven runFullPipeline + _runStage dispatch + auto-promote.
//
// scripts/test_lnm_app.mjs is 100% source-grep — it asserts that the
// for-loop and case statements EXIST but never that they actually run
// the right stages in the right order. A regression where _runStage
// returns early after the first case, or runFullPipeline `return`s
// inside the loop, passes the source-grep but breaks the chain.
//
// This test stubs the browser globals (niivue, document, fetch, etc.)
// just enough to import LesionNetworkMappingApp, then:
//   - Replaces _runStage with a recording spy.
//   - Calls runFullPipeline with a synthetic pipeline.
//   - Asserts every stage was dispatched in declared order.
//   - Verifies an exception in one stage halts the chain (the for-loop
//     `try/catch ... return` path).
//   - Verifies _autoPromotePipeline switches selectedPipeline only
//     when the user hasn't manually picked.
//   - Verifies loading a structural image does not start processing;
//     the user must click Run analysis or an explicit stage button.

import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as niftiModule from 'nifti-reader-js';
import { writeNifti1 } from '../web/js/modules/nifti-writer.js';
import { runCurrent } from '../web/js/modules/current-task.js';
import { LESION_MASK_COLORMAP_ID } from '../web/js/app/lnm-labels.js';
import {
  VOLUME_SPACES,
  atlasVolumeSpace,
  getSpatialMetadata,
  tagSpatialFile
} from '../web/js/modules/spatial-file.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---- Stub browser globals before importing the orchestrator ----
// Niivue constructor is called in LesionNetworkMappingApp's constructor.
// We never touch the resulting nv instance in these tests.
globalThis.niivue = {
  SHOW_RENDER: { NEVER: 0, AUTO: 2 },
  Niivue: class {
    constructor() {}
    async attachTo() {}
    setMultiplanarPadPixels() {}
    setSliceType() {}
    sliceTypeMultiplanar = 0;
  }
};

// Minimal document stub — bindEvents() walks the DOM looking for IDs
// during init(). We never call init() in these tests so most of
// document is unused; but the constructor instantiates ConsoleOutput,
// ProgressManager, ModalManager which read DOM IDs lazily on .log()
// etc. Provide a no-op querySelector chain.
globalThis.document = {
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({
    appendChild: () => {},
    setAttribute: () => {},
    addEventListener: () => {},
    style: {},
    classList: { add: () => {}, remove: () => {}, contains: () => false }
  }),
  addEventListener: () => {},
  body: { appendChild: () => {} }
};
globalThis.window = globalThis;
globalThis.location = { href: 'http://localhost:8080/' };
globalThis.URL.createObjectURL = () => 'blob:fake';
globalThis.URL.revokeObjectURL = () => {};
globalThis.Blob = class {
  constructor(parts) { this.parts = parts || []; }
  async arrayBuffer() {
    const first = this.parts[0];
    if (first instanceof ArrayBuffer) return first;
    if (ArrayBuffer.isView(first)) {
      return first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength);
    }
    if (first && typeof first.arrayBuffer === 'function') return first.arrayBuffer();
    return new ArrayBuffer(0);
  }
};
globalThis.File = class {
  constructor(parts, name) { this.parts = parts; this.name = name; }
  async arrayBuffer() {
    const first = this.parts?.[0];
    if (first instanceof ArrayBuffer) return first;
    if (ArrayBuffer.isView(first)) {
      return first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength);
    }
    if (first && typeof first.arrayBuffer === 'function') return first.arrayBuffer();
    return new ArrayBuffer(0);
  }
};

const { LesionNetworkMappingApp, formatVersionLabel, formatKbVersion } =
  await import(pathToFileURL(path.join(ROOT, 'web/js/lnm-app.js')).href);

// A stub stands for the shared ViewerController, whose loads run the caller's
// check and then commit in one step.
function checkThenCommit(stub) {
  for (const [name, optionsAt] of [['loadBaseVolume', 1], ['loadOverlay', 3], ['loadVolumeStack', 1]]) {
    const load = stub?.[name];
    if (!load) continue;
    stub[name] = async (...args) => {
      const { assertCurrent, onCommit, replaceStage, ...options } = args[optionsAt] || {};
      const recorded = [...args];
      if (args[optionsAt]) recorded[optionsAt] = options;
      const result = await load(...recorded);
      assertCurrent?.();
      if (replaceStage) stub.removeVolumeForStage?.(options.stage);
      onCommit?.();
      return result;
    };
  }
  return stub;
}

function makeApp() {
  const app = new LesionNetworkMappingApp();
  let viewerController = checkThenCommit(app.viewerController);
  Object.defineProperty(app, 'viewerController', {
    get: () => viewerController,
    set: (stub) => {
      viewerController = checkThenCommit(stub);
    }
  });
  // Capture updateOutput so we can inspect status messages without
  // dragging in ConsoleOutput's DOM dependency.
  app._messages = [];
  app.updateOutput = (m) => { app._messages.push(m); };
  return app;
}

function useMockElements(elementsById) {
  const originalGetElementById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => elementsById[id] || null;
  return () => { globalThis.document.getElementById = originalGetElementById; };
}

function waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Every suspension, including rejection into catch/finally, has the same gate.
for (const failed of [false, true]) {
  for (const boundary of [0, 1, 2]) {
    const app = makeApp();
    const writes = [];
    let release;
    const task = runCurrent(app.owner('mask'), (function* () {
      try {
        for (let index = 0; index < 3; index += 1) {
          if (index === boundary) {
            yield new Promise((resolve, reject) => {
              release = () => failed ? reject(new Error('late failure')) : resolve();
            });
          } else yield Promise.resolve();
          writes.push(index);
        }
      } catch {
        writes.push('catch');
      } finally {
        writes.push('finally');
      }
    })());
    await waitForMicrotaskCondition(() => release, 'the selected suspension must start');
    app.cancelImports('mask');
    release();
    await assert.rejects(task, { name: 'AbortError' });
    assert.deepEqual(writes, Array.from({ length: boundary }, (_, index) => index));
  }
}
{
  const writes = [];
  const value = await runCurrent(() => {}, (function* () {
    try {
      yield Promise.reject(new Error('current failure'));
    } catch (error) {
      writes.push(error.message);
    }
    return yield Promise.resolve('completed');
  })());
  assert.deepEqual(writes, ['current failure']);
  assert.equal(value, 'completed');
}

// Review ownership must reach preparation helpers, before they start worker work.
{
  const app = makeApp();
  app.structuralFile = { name: 'T1.nii', arrayBuffer: async () => new ArrayBuffer(0) };
  let releaseManifest;
  app.ensureManifest = () => new Promise(resolve => { releaseManifest = resolve; });
  const sent = [];
  app.executor = {
    loadVolume: async () => { sent.push('load'); },
    runSynthStrip: async () => {
      sent.push('extract');
      app._resolveStageData('brainmask', {});
      app._resolveStepComplete('brainmask');
    }
  };
  app.maskReviewActive = true;
  const alignment = app.prealignToMni160({ confirming: true, assertCurrent: app.owner('pipeline', 'mask') });
  app.beginImport('mask');
  releaseManifest({ modelAssets: [{ id: 'lnm-synthstrip', supportStatus: 'supported', sourceUrl: 'https://example.test/model.onnx' }] });
  await assert.rejects(alignment, { name: 'AbortError' });
  assert.deepEqual(sent, [], 'a replaced confirmation must not launch brain extraction for its successor');
}

// Failure while preparing a seed ends the current review, like drawing failure.
{
  const app = makeApp();
  app.nativeStructuralFile = { name: 'T1.nii' };
  app.ensureNativeStructuralInfo = async () => ({});
  app.loadViewerBaseVolume = async () => true;
  app.maskDrawingController = { loadBrainMaskFile: async () => {}, close() {} };
  app.resampleSeedMaskToNative = async () => { throw new Error('seed preparation failed'); };
  await assert.rejects(app.startLesionMaskReview({ seedFile: { name: 'seed.nii' } }), /seed preparation failed/);
  assert.equal(app.maskReviewActive, false, 'failed seed preparation must release the review base lock');
}

// The asynchronous stage-to-review handoff also belongs to its original run.
{
  const app = makeApp();
  let reviews = 0;
  app.runLesionSegmentation = async () => { app.cancelImports('pipeline'); };
  app.startLesionMaskReview = async () => { reviews += 1; };
  await assert.rejects(app._runStage({ module: 'inference-pipeline' }), { name: 'AbortError' });
  assert.equal(reviews, 0, 'a superseded segmentation must not start a review on the replacement subject');
}

// Top-level cancellation still resolves, without clearing a successor's pause.
{
  const app = makeApp();
  app.structuralFile = { name: 'T1.nii' };
  const replacement = { pipeline: {}, nextStageIndex: 2 };
  app._runPipelineWithStatus = async () => {
    app.cancelImports('pipeline');
    app._pendingMaskResume = replacement;
    return 'stopped';
  };
  assert.equal(await app.runLesionPreparation(), undefined);
  assert.equal(app._pendingMaskResume, replacement);
}

// Replacing a review also settles worker waits owned by that review.
{
  const app = makeApp();
  let cancelled = 0;
  app.executor = { running: true, cancel() { cancelled += 1; this.running = false; } };
  app._pipelineRunning = true;
  app._workerRun = app.owner('pipeline', 'mask');
  const waiting = app._waitForStageData('brainmask');
  app.beginImport('mask');
  assert.equal(cancelled, 1, 'a superseded review worker must be cancelled before its replies are dropped');
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(app._pipelineRunning, false);
}

// Failed preparation must release its waits even before the first worker command.
for (const method of ['runBrainExtraction', 'runLesionSegmentation', 'runDeepIslesSegmentation']) {
  const app = makeApp();
  app.structuralFile = app.nativeStructuralFile = { name: 'T1.nii', arrayBuffer: async () => { throw new Error('read failed'); } };
  app.deepIslesDwiFile = app.structuralFile;
  app.deepIslesAdcFile = app.structuralFile;
  app.deepIslesSeedCanReviewOnNativeT1 = async () => true;
  app.ensureManifest = async () => ({ modelAssets: [
    { id: 'lnm-synthstrip', supportStatus: 'supported', sourceUrl: 'https://example.test/strip.onnx' },
    { id: 'lnm-stroke-lesion', supportStatus: 'supported', sourceUrl: 'https://example.test/stroke.onnx' },
    { id: 'lnm-deepisles-seals-fold0', supportStatus: 'supported', sourceUrl: 'https://example.test/seals.onnx' }
  ] });
  await assert.rejects(app[method](), /read failed/);
  assert.equal(app._stageDataResolvers.size, 0, `${method} must release stage waits after preparation failure`);
  assert.equal(app._stepCompleteResolvers.size, 0, `${method} must release completion waits after preparation failure`);
}

// A replacement upload may fail before opening its own review.
{
  const app = makeApp();
  app.nativeStructuralFile = { name: 'T1.nii' };
  let release;
  app.ensureNativeStructuralInfo = async () => ({});
  app.loadViewerBaseVolume = async () => true;
  app.maskDrawingController = { loadBrainMaskFile: async () => {}, close() {} };
  app.resampleSeedMaskToNative = () => new Promise(resolve => { release = resolve; });
  const old = app.startLesionMaskReview({ seedFile: { name: 'seed.nii' } });
  await waitForMicrotaskCondition(() => release, 'review seed preparation must begin');
  app.beginImport('mask');
  assert.equal(app.maskReviewActive, false, 'superseding a preparing review must release its base lock before the next upload is decoded');
  release(null);
  await assert.rejects(old, { name: 'AbortError' });
}

// Cancellation also ends a review that is still preparing its drawing.
{
  const app = makeApp();
  app.nativeStructuralFile = { name: 'T1.nii' };
  app.ensureNativeStructuralInfo = async () => ({});
  app.loadViewerBaseVolume = async () => true;
  app.maskDrawingController = { loadBrainMaskFile: async () => {}, close() {} };
  let release;
  app.resampleSeedMaskToNative = () => new Promise(resolve => { release = resolve; });
  let drawingLoads = 0;
  app.viewerLoad = async () => { drawingLoads += 1; };
  app.beginStatus('Preparing');
  const review = app.startLesionMaskReview({ seedFile: { name: 'seed.nii' } });
  await waitForMicrotaskCondition(() => release, 'review seed preparation must begin');
  app.invalidatePipeline('cancelled by the user');
  assert.equal(app.maskReviewActive, false, 'cancelling unfinished review preparation must release its base lock immediately');
  release(null);
  await assert.rejects(review, { name: 'AbortError' });
  assert.equal(drawingLoads, 0, 'cancelled review preparation must not open a drawing later');
  assert.equal(app._preparingMaskReview, null);
}

// Download callbacks belong to the result computation that requested them.
{
  const app = makeApp();
  app.selectedAtlasOptionId = 'yeo7';
  const option = app.getAtlasOption();
  app.overlapResult = { atlasOption: option, parcelResult: { parcels: [{ label: 1 }] } };
  app.ensureManifest = async () => ({ connectomeAssets: [{
    id: option.connectomeAssetId,
    supportStatus: 'supported',
    sourceUrl: 'https://example.test/held-connectome.bin'
  }] });
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  let stream;
  globalThis.caches = undefined;
  globalThis.fetch = async () => ({
    ok: true,
    headers: { get: () => '8' },
    body: new ReadableStream({ start(controller) { stream = controller; } })
  });
  const progress = [];
  app.handleWorkerProgress = (...args) => progress.push(args);
  try {
    const map = app.runFcNetworkMap();
    await waitForMicrotaskCondition(() => stream, 'connectome download must begin');
    app.clearDerivedResults();
    stream.enqueue(new Uint8Array(8));
    await waitMs(0);
    stream.error(new Error('end held download'));
    await assert.rejects(map, /end held download/);
    assert.deepEqual(progress, [], 'a superseded download must not overwrite replacement progress');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  }
}

// Cleanup from old work must leave a current worker and its waiters alone.
{
  const app = makeApp();
  let cancelled = 0;
  app.executor = { running: true, cancel() { cancelled += 1; } };
  const obsolete = app.owner('pipeline', 'mask');
  const oldWait = app._waitForStageData('brainmask', obsolete);
  const sharedWorker = app.owner('pipeline');
  app._workerRun = sharedWorker;
  app.beginImport('mask');
  await assert.rejects(oldWait, { name: 'AbortError' });
  const current = app.owner('pipeline', 'mask');
  const newWait = app._waitForStageData('brainmask', current);
  app.releaseWorkerWaits(obsolete);
  assert.equal(cancelled, 0, 'a current shared worker remains available to the replacement review');
  assert.equal(app._stageDataResolvers.get('brainmask').length, 1);
  app._resolveStageData('brainmask', 'new mask');
  assert.equal(await newWait, 'new mask');
}

// QC preparation cannot borrow a replacement subject after the template load.
for (const method of ['renderMniRegistrationQc', 'renderCheckerboardRegistrationQc', 'renderDisplacementRegistrationQc']) {
  const app = makeApp();
  let release;
  const prepared = new Promise(resolve => { release = resolve; });
  app.registeredT1MniFile = app.displacementMagnitudeFile = { name: 'old.nii' };
  app.ensureRegistrationTemplateFile = () => prepared;
  app.ensureRegistrationCheckerboardFile = () => prepared;
  let stacks = 0;
  app.loadViewerVolumeStack = async () => { stacks += 1; };
  const rendering = app[method]();
  app.cancelImports('pipeline');
  release({ name: 'template.nii' });
  await assert.rejects(rendering, { name: 'AbortError' });
  assert.equal(stacks, 0, `${method} must not launch a viewer load on its successor`);
}

// Supersession while a seed is prepared settles the old status without killing
// the pipeline-owned brain-mask worker that the new review can still use.
{
  const app = makeApp();
  app.nativeStructuralFile = { name: 'T1.nii' };
  app.ensureNativeStructuralInfo = async () => ({});
  app.loadViewerBaseVolume = async () => true;
  app.maskDrawingController = { loadBrainMaskFile: async () => {}, close() {} };
  let release;
  app.resampleSeedMaskToNative = () => new Promise(resolve => { release = resolve; });
  app.beginStatus('Preparing');
  const old = app.startLesionMaskReview({ seedFile: { name: 'seed.nii' } });
  await waitForMicrotaskCondition(() => release, 'seed must start');
  app.beginImport('mask');
  assert.equal(app._pipelineRunning, false);
  release(null);
  await assert.rejects(old, { name: 'AbortError' });
}

// A dispatch failure releases worker activity as well as registered waits.
{
  const app = makeApp();
  const owner = app.owner('pipeline', 'mask');
  let cancelled = 0;
  app.executor = { running: true, cancel() { cancelled += 1; this.running = false; } };
  app._workerRun = owner;
  const old = app._waitForStageData('segmentation', owner);
  app.finishWorkerTask(owner, new Error('post failed'));
  await assert.rejects(old, { name: 'AbortError' });
  assert.equal(cancelled, 1);
  assert.equal(app.executor.running, false);
  const nextOwner = app.owner('pipeline', 'mask');
  app._workerRun = nextOwner;
  app.executor.running = true;
  app.finishWorkerTask(owner, new Error('late failure'));
  assert.equal(cancelled, 1, 'old failure cleanup cannot terminate the successor worker');
  assert.equal(app.executor.running, true);
}

// ---- A handler without a check is refused, and ownership decides what it may write ----
{
  const app = makeApp();
  assert.throws(() => app.unlessSuperseded(() => {}), TypeError, 'a handler without a check is refused');
  assert.throws(() => app.reportFailure('Load failed'), TypeError, 'a report without a check is refused');

  const owner = app.owner('pipeline', 'lesion');
  app.reportFailure('Load failed', owner)(new Error('disk'));
  assert.deepEqual(app._messages, ['Load failed: disk'], 'a current action reports its failure');
  app.cancelImports('pipeline');
  app.reportFailure('Load failed', owner)(new Error('disk'));
  let handled = 0;
  app.unlessSuperseded(owner, () => {
    handled += 1;
  })(new Error('disk'));
  assert.deepEqual(app._messages, ['Load failed: disk'], 'an ordinary error from a superseded action is not reported');
  assert.equal(handled, 0, 'and its handler writes nothing');
  owner.renew();
  app.reportFailure('Load failed', owner)(new Error('again'));
  assert.equal(app._messages.at(-1), 'Load failed: again', 'an action that replaced the subject itself still owns it');
  app.reportFailure('Load failed', owner)(new DOMException('replaced', 'AbortError'));
  assert.equal(app._messages.length, 2, 'an AbortError from a nested turn is not reported either');
}

// ---- One log: every message reaches the technical log once, in full, with its level ----
{
  const app = new LesionNetworkMappingApp();
  const technical = [];
  app.technicalConsole = { log: (message, options) => technical.push({ message, options }) };

  app.updateOutput('Loaded: sub-M2001_ses-1076_acq-tfl3_run-4_T1w.nii.gz');
  app.updateOutput('Structural image ready: sub-M2001_ses-1076_acq-tfl3_run-4_T1w.nii.gz');
  app.updateOutput('Worker log line', { source: 'worker' });
  app.updateOutput("Stage 'register' (registration) failed: synthetic failure");
  app.updateOutput('Brain mask overlay unavailable');

  assert.deepEqual(
    technical,
    [
      { message: 'Loaded: sub-M2001_ses-1076_acq-tfl3_run-4_T1w.nii.gz', options: { level: 'info', source: 'app' } },
      { message: 'Structural image ready: sub-M2001_ses-1076_acq-tfl3_run-4_T1w.nii.gz', options: { level: 'info', source: 'app' } },
      { message: 'Worker log line', options: { level: 'info', source: 'worker' } },
      { message: "Stage 'register' (registration) failed: synthetic failure", options: { level: 'error', source: 'app' } },
      { message: 'Brain mask overlay unavailable', options: { level: 'warning', source: 'app' } }
    ],
    'each message is logged once with its original text, level and source'
  );
  assert.equal(app.console, undefined, 'there is no second log');
}

function makeNiftiFile(name, buffer) {
  return {
    name,
    async arrayBuffer() { return buffer; }
  };
}

function decodeNiftiForTest(buffer) {
  const nifti = niftiModule.default || niftiModule;
  let buf = buffer;
  const bytes = new Uint8Array(buf);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) buf = nifti.decompress(buf);
  const header = nifti.readHeader(buf);
  const imageBuffer = nifti.readImage(header, buf);
  const byteOffset = imageBuffer.byteOffset || 0;
  let data;
  switch (header.datatypeCode) {
    case 2:
      data = new Uint8Array(imageBuffer, byteOffset);
      break;
    case 4:
      data = new Int16Array(imageBuffer, byteOffset);
      break;
    case 16:
      data = new Float32Array(imageBuffer, byteOffset);
      break;
    default:
      data = new Uint8Array(imageBuffer, byteOffset);
  }
  return {
    header,
    dims: [Number(header.dims[1]), Number(header.dims[2]), Number(header.dims[3])],
    data
  };
}

function assertAffineClose(actual, expected, message, tolerance = 1e-5) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      assert.ok(
        Math.abs(actual[r][c] - expected[r][c]) < tolerance,
        `${message}: affine[${r}][${c}] got ${actual[r][c]}, expected ${expected[r][c]}`
      );
    }
  }
}

function installMockDownloadCache() {
  const originalCaches = globalThis.caches;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const entries = new Map();
  const deletes = [];
  globalThis.caches = {
    open: async (name) => {
      assert.equal(name, 'lnm-mask-downloads-v1',
        'mask downloads must use the dedicated Cache Storage bucket');
      return {
        put: async (url, response) => { entries.set(url, response); },
        match: async (url) => entries.get(url),
        delete: async (url) => {
          deletes.push(url);
          entries.delete(url);
          return true;
        }
      };
    }
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      ...(globalThis.navigator || {}),
      serviceWorker: { controller: {} }
    }
  });
  return {
    entries,
    deletes,
    restore() {
      globalThis.caches = originalCaches;
      if (navigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
      } else {
        delete globalThis.navigator;
      }
    }
  };
}

function makeClassList(initial = []) {
  const classes = new Set(initial);
  return {
    add: (...names) => names.forEach(name => classes.add(name)),
    remove: (...names) => names.forEach(name => classes.delete(name)),
    contains: (name) => classes.has(name),
    toggle: (name, force) => {
      const shouldAdd = force === undefined ? !classes.has(name) : !!force;
      if (shouldAdd) classes.add(name);
      else classes.delete(name);
      return shouldAdd;
    }
  };
}

async function waitForMicrotaskCondition(predicate, message, attempts = 20) {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail(message);
}

// ---- Test 1: runFullPipeline dispatches every stage in declared order ----
{
  const app = makeApp();
  const calls = [];
  app._runStage = async (stage) => { calls.push(stage.id); };
  // Skip the precondition gate for parcel-overlap-first pipelines.
  app._lesionFileMatchesAtlasGrid = async () => true;
  app.lesionFile = {};   // satisfy precondition
  app.selectedPipeline = {
    id: 'test-pipeline',
    displayName: 'Test',
    stages: [
      { id: 'overlap', module: 'parcel-overlap', required: true },
      { id: 'fc',      module: 'fc-weighted-sum', required: true },
      { id: 'thresh',  module: 'threshold', required: false }
    ]
  };
  await app.runFullPipeline();
  assert.deepEqual(calls, ['overlap', 'fc', 'thresh'],
    `expected stages in declared order; got ${JSON.stringify(calls)}`);
  // _perfStats accumulated one entry per stage.
  assert.equal(app._perfStats.length, 3,
    `expected 3 perf entries; got ${app._perfStats.length}`);
  assert.deepEqual(
    app._perfStats.map(s => s.id),
    ['overlap', 'fc', 'thresh'],
    'perf entries must match stage order'
  );
}

// ---- Test 2: a stage exception halts the chain (no further stages run) ----
{
  const app = makeApp();
  const calls = [];
  app._runStage = async (stage) => {
    calls.push(stage.id);
    if (stage.id === 'fc') throw new Error('synthetic FC failure');
  };
  app._lesionFileMatchesAtlasGrid = async () => true;
  app.lesionFile = {};
  app.selectedPipeline = {
    id: 'test-pipeline',
    displayName: 'Test',
    stages: [
      { id: 'overlap', module: 'parcel-overlap', required: true },
      { id: 'fc',      module: 'fc-weighted-sum', required: true },
      { id: 'thresh',  module: 'threshold', required: false }
    ]
  };
  await app.runFullPipeline();
  assert.deepEqual(calls, ['overlap', 'fc'],
    `expected chain to halt after the failing stage; got ${JSON.stringify(calls)}`);
  // The failure message must surface to the user.
  assert.ok(
    app._messages.some(m => /Stage 'fc'.*failed.*synthetic FC failure/.test(m)),
    `expected a 'Stage fc failed' message; got ${JSON.stringify(app._messages)}`
  );
}

// ---- Test 3: precondition gate — parcel-overlap-first pipeline + missing
//      lesion file -> no stages run ----
{
  const app = makeApp();
  const calls = [];
  app._runStage = async (stage) => { calls.push(stage.id); };
  app.lesionFile = null;   // missing!
  app.selectedPipeline = {
    id: 'test-pipeline', displayName: 'Test',
    stages: [{ id: 'overlap', module: 'parcel-overlap', required: true }]
  };
  await app.runFullPipeline();
  assert.deepEqual(calls, [],
    `parcel-overlap-first pipeline must NOT run without a lesion file; got ${JSON.stringify(calls)}`);
}

// ---- Test 4: precondition gate — brain-extraction-first pipeline +
//      missing structural -> no stages run ----
{
  const app = makeApp();
  const calls = [];
  app._runStage = async (stage) => { calls.push(stage.id); };
  app.structuralFile = null;
  app.selectedPipeline = {
    id: 'test-pipeline', displayName: 'Test',
    stages: [
      { id: 'brain', module: 'brain-extraction', required: true },
      { id: 'overlap', module: 'parcel-overlap', required: true }
    ]
  };
  await app.runFullPipeline();
  assert.deepEqual(calls, [],
    `brain-extraction-first pipeline must NOT run without structural; got ${JSON.stringify(calls)}`);
}

// ---- Test 5: _autoPromotePipeline follows the currently loaded input ----
{
  const app = makeApp();
  assert.equal(app.selectedPipeline?.id, 'lnm-yeo-auto',
    'default Run analysis pipeline should be the structural-T1 auto chain');

  app._autoPromotePipeline('lnm-yeo-auto');
  assert.equal(app.selectedPipeline?.id, 'lnm-yeo-auto',
    'structural T1 input should select the full auto pipeline');

  app._autoPromotePipeline('lnm-network-map');
  assert.equal(app.selectedPipeline?.id, 'lnm-network-map',
    'researcher-mode Yeo mask input should select the manual network-map pipeline');
}

// ---- Test 6: _runStage rejects unknown modules (catches manifest typos) ----
{
  const app = makeApp();
  await assert.rejects(
    () => app._runStage({ id: 'x', module: 'made-up-module' }),
    /unknown module/i,
    '_runStage must throw on an unrecognised module name'
  );
  await assert.rejects(
    () => app._runStage(null),
    /must declare a module/i,
    '_runStage must throw on a null stage'
  );
}

// ---- Test 7: setStructural only loads/selects; it must not run SynthStrip ----
{
  const app = makeApp();
  const loaded = [];
  let synthStripCalls = 0;
  app.viewerController = {
    loadBaseVolume: async (file, opts) => { loaded.push({ file, opts }); }
  };
  app.runBrainExtraction = async () => { synthStripCalls += 1; };
  const file = { name: 'subject-t1.nii.gz' };

  await app.setStructural(file);

  assert.equal(app.structuralFile, file, 'setStructural must store the structural file');
  assert.equal(loaded.length, 1, 'setStructural must still load the structural into the viewer');
  assert.equal(app.selectedPipeline?.id, 'lnm-yeo-auto',
    'setStructural must still select the auto T1 pipeline for the later Run analysis click');
  assert.equal(synthStripCalls, 0,
    'setStructural must not call runBrainExtraction; users explicitly start processing');
}

// ---- A completed base load does not authorize a replaced import's continuation ----
for (const kind of ['structural', 'lesion']) {
  const app = makeApp();
  app.viewerController = { loadBaseVolume: async () => true };
  const commit = app.commitViewerBase.bind(app);
  app.commitViewerBase = (file) => {
    commit(file);
    queueMicrotask(() => app.cancelImports(kind));
  };
  const file = { name: `replaced-${kind}.nii` };
  const importFile = kind === 'structural' ? app.setStructural(file) : app.setLesion(file);
  await assert.rejects(importFile, { name: 'AbortError' }, `${kind} rechecks before reporting readiness`);
  assert.ok(!app._messages.some(message => message.includes(`ready: ${file.name}`)), 'a replaced import stays silent');
}

// ---- Test 7a: lesion masks render with the dedicated blue colormap ----
{
  const app = makeApp();
  const overlayCalls = [];
  const renderedStacks = [];
  app.structuralFile = { name: 'subject-t1.nii' };
  app.viewerController = {
    removeVolumeForStage: () => false,
    loadOverlay: async (...args) => { overlayCalls.push(args); },
    loadVolumeStack: async (entries) => { renderedStacks.push(entries); }
  };
  const lesion = { name: 'manual-lesion.nii' };

  await app.setLesion(lesion);
  app.networkMapFile = { name: 'network-map.nii' };
  app.networkMapSpacing = [1, 1, 1];
  assert.equal(overlayCalls.at(-1)[1], LESION_MASK_COLORMAP_ID,
    'manual lesion overlays must render with the blue lesion colormap');

  await app.displayNetworkMapOnYeoTemplate({
    data: new Uint8Array([0, 1, 1, 0, 0, 1, 0, 0]),
    dims: [2, 2, 2]
  }, [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
  ]);
  const lesionEntry = renderedStacks.at(-1).find(entry => entry.stage === 'lesion');
  assert.equal(lesionEntry.colormap, LESION_MASK_COLORMAP_ID,
    'Yeo-grid lesion overlays must render with the blue lesion colormap');
}

// ---- A head CT in the structural input: recognised, windowed, and read by the CT model ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const N = 24;
  const dims = [N, N, N];
  const affine = Float64Array.from([1, 0, 0, -12, 0, 1, 0, -12, 0, 0, 2, -24]);
  const grid = { dims, spacing: [1, 1, 2], affine };
  // Air, a skull shell and brain, in Hounsfield units.
  const hu = new Float32Array(N ** 3).fill(-1000);
  for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const r = Math.hypot(x - 11.5, y - 11.5, z - 11.5);
    if (r <= 8) hu[x + N * (y + N * z)] = 34;
    else if (r <= 10) hu[x + N * (y + N * z)] = 900;
  }
  const ctFile = new File([writeNifti1(hu, grid)], 'head.nii.gz');
  const t1File = new File([writeNifti1(Float32Array.from(hu, value => (value === 34 ? 600 : value === 900 ? 60 : 0)), grid)], 't1.nii');
  const read = async file => {
    const buffer = await file.arrayBuffer();
    const header = globalThis.nifti.readHeader(buffer);
    const ctor = { 2: Uint8Array, 16: Float32Array }[header.datatypeCode];
    return { header, data: new ctor(globalThis.nifti.readImage(header, buffer)) };
  };

  assert.equal(await app.headCtStandIn(t1File), t1File, 'a T1 stays the file it is');
  const unreadable = new File(['not an image'], 'notes.txt');
  assert.equal(await app.headCtStandIn(unreadable), unreadable, 'a file that is no image is left for the structural input to report');
  const offset = new File([writeNifti1(Float32Array.from(hu, value => value + 1024), grid)], 'offset.nii');
  assert.equal(await app.headCtStandIn(offset), offset, 'a CT stored 1024 above Hounsfield units is not guessed at');
  assert.match(app._messages.at(-1), /offset\.nii looks like a CT stored 1024 above Hounsfield units\. It is read as a T1/);
  // A file replaced while it was being read writes nothing, not even this warning.
  {
    const before = app._messages.length;
    let current = true;
    const reading = app.headCtStandIn(offset, { assertCurrent: () => { if (!current) throw new DOMException('replaced', 'AbortError'); } });
    current = false;
    await assert.rejects(reading, { name: 'AbortError' });
    assert.equal(app._messages.length, before, 'a superseded CT read logs nothing');
    // The same through the structural input: another file is chosen while this one is decoded.
    const replacedWhileDecoded = new File([await offset.arrayBuffer()], 'offset.nii');
    const readBytes = replacedWhileDecoded.arrayBuffer.bind(replacedWhileDecoded);
    replacedWhileDecoded.arrayBuffer = async () => { app.beginImport('structural'); return readBytes(); };
    app.readScanInput = async () => replacedWhileDecoded;
    await assert.rejects(app.importInput('structural', [replacedWhileDecoded], () => assert.fail('a replaced import keeps nothing')), { name: 'AbortError' });
    assert.equal(app._messages.length, before, 'an import replaced during the CT read logs nothing');
  }

  const standIn = await app.headCtStandIn(ctFile);
  assert.notEqual(standIn, ctFile);
  assert.equal(standIn.name, 'head_ct-window.nii');
  const windowed = await read(standIn);
  assert.deepEqual([...new Set(windowed.data)].sort((a, b) => a - b), [0, 34, 100], 'air and bone are cut to the 0 to 100 HU window, brain is kept');
  assert.deepEqual([windowed.header.dims[1], windowed.header.dims[2], windowed.header.dims[3]], dims);
  assert.deepEqual(Array.from(windowed.header.pixDims.slice(1, 4)), [1, 1, 2]);
  assert.deepEqual(windowed.header.affine.slice(0, 3).flat(), Array.from(affine), 'the stand-in is on the grid of the CT');
  assert.deepEqual([windowed.header.cal_min, windowed.header.cal_max], [0, 80], 'the viewer opens it on the brain window');

  // qform-only CT preserves its affine; big-endian CT is detected; scl_slope=0 ignores scl_inter.
  {
    const rawBuf = new Uint8Array(await ctFile.arrayBuffer()).slice();
    const view = new DataView(rawBuf.buffer);
    // Clear sform, keep qform (code 1) with origin (20, -5, 40) and spacing 1x1x4.
    view.setInt16(252, 1, true);
    view.setInt16(254, 0, true);
    view.setFloat32(76, 1, true);
    view.setFloat32(80, 1, true);
    view.setFloat32(84, 1, true);
    view.setFloat32(88, 4, true);
    view.setFloat32(256, 0, true);
    view.setFloat32(260, 0, true);
    view.setFloat32(264, 0, true);
    view.setFloat32(268, 20, true);
    view.setFloat32(272, -5, true);
    view.setFloat32(276, 40, true);
    for (let o = 280; o < 328; o += 4) view.setFloat32(o, 0, true);
    const qformStandIn = await app.headCtStandIn(new File([rawBuf.buffer], 'qform-only.nii'));
    assert.equal(qformStandIn.name, 'qform-only_ct-window.nii');
    const qformDecoded = await read(qformStandIn);
    assert.deepEqual(qformDecoded.header.affine.slice(0, 3).flat(), [1, 0, 0, 20, 0, 1, 0, -5, 0, 0, 4, 40]);

    // Big-endian NIfTI-1 int16 CT must still be detected as CT.
    const beBuf = new ArrayBuffer(352 + hu.length * 2);
    const be = new DataView(beBuf);
    be.setInt32(0, 348, false);
    be.setInt16(40, 3, false);
    be.setInt16(42, dims[0], false);
    be.setInt16(44, dims[1], false);
    be.setInt16(46, dims[2], false);
    be.setInt16(70, 4, false);
    be.setInt16(72, 16, false);
    be.setFloat32(80, 1, false);
    be.setFloat32(84, 1, false);
    be.setFloat32(88, 2, false);
    be.setFloat32(108, 352, false);
    be.setFloat32(112, 1, false);
    be.setFloat32(116, 0, false);
    be.setInt16(254, 1, false);
    affine.forEach((v, idx) => be.setFloat32(280 + idx * 4, v, false));
    be.setUint8(344, 0x6e);
    be.setUint8(345, 0x2b);
    be.setUint8(346, 0x31);
    for (let i = 0; i < hu.length; i++) be.setInt16(352 + i * 2, Math.round(hu[i]), false);
    const beStandIn = await app.headCtStandIn(new File([beBuf], 'big-endian.nii'));
    assert.equal(beStandIn.name, 'big-endian_ct-window.nii');

    // Per NIfTI-1, scl_slope === 0 disables scaling even if scl_inter is -1024.
    const zeroSlopeBuf = new Uint8Array(writeNifti1(Float32Array.from(hu, v => v + 1024), grid)).slice();
    const zsView = new DataView(zeroSlopeBuf.buffer);
    zsView.setFloat32(112, 0, true);
    zsView.setFloat32(116, -1024, true);
    const zsFile = new File([zeroSlopeBuf.buffer], 'zero-slope.nii');
    assert.equal(await app.headCtStandIn(zsFile), zsFile, 'scl_slope=0 must ignore scl_inter=-1024');

    // Metre-encoded CT (xyzt_units=1) is normalised to millimetres when writing the stand-in.
    const metreBuf = new Uint8Array(writeNifti1(hu, {
      dims,
      spacing: [0.001, 0.001, 0.005],
      affine: [0.001, 0, 0, -0.01, 0, 0.001, 0, -0.01, 0, 0, 0.005, -0.05]
    })).slice();
    new DataView(metreBuf.buffer).setUint8(123, 1);
    const metreStandIn = await app.headCtStandIn(new File([metreBuf.buffer], 'metres.nii'));
    assert.equal(metreStandIn.name, 'metres_ct-window.nii');
    const metreDecoded = await read(metreStandIn);
    assert.deepEqual(Array.from(metreDecoded.header.pixDims.slice(1, 4)).map(v => Number(v.toFixed(3))), [1, 1, 5]);
    assert.ok(Math.abs(metreDecoded.header.affine[2][2] - 5) < 1e-4, 'metre affine scaled to mm');

    // Rank-4 header with dims[4] === 0 is not treated as a singleton 3D volume.
    const bad4dBuf = new Uint8Array(await ctFile.arrayBuffer()).slice();
    const b4 = new DataView(bad4dBuf.buffer);
    b4.setInt16(40, 4, true);
    b4.setInt16(48, 0, true);
    const bad4dFile = new File([bad4dBuf.buffer], 'bad4d.nii');
    assert.equal(await app.headCtStandIn(bad4dFile), bad4dFile, 'rank-4 with 0 frames must not be accepted as singleton');
  }

  app.loadViewerBaseVolume = async () => {};
  await app.setStructural(standIn);
  assert.equal(app.structuralCt.source, ctFile, 'the structural image remembers the CT it stands in for');
  assert.match(app._messages.at(-1), /^Head CT ready: head\.nii\.gz\. It is in Hounsfield units, so it is shown and analysed through the 0 to 100 HU soft-tissue window, and lesion candidates come from the CT model\.$/);

  app.manifest = {
    modelAssets: [
      { id: 'lnm-synthstrip', sourceUrl: 'https://example.test/models/synthstrip.onnx', supportStatus: 'supported' },
      { id: 'lnm-stroke-lesion', sourceUrl: 'https://example.test/models/lnm-stroke-lesion.onnx', supportStatus: 'supported', probabilityThreshold: 0.4, sourceVersion: 'SynthStroke-test' },
      { id: 'calmar-ct-lesion-aisd', sourceUrl: 'https://example.test/models/calmar-ct-lesion-aisd.onnx', supportStatus: 'supported', probabilityThreshold: 0.45,
        licence: 'Non-commercial research use, trained on AISD', sourceVersion: 'CT-test', preprocessing: { paddingMode: 'minimum' } }
    ]
  };
  app.viewerController = { clearVolumes() {}, removeVolumeForStage: () => false, loadOverlay: async () => {}, setStageVisible() {} };
  app.nv.opts = { multiplanarShowRender: globalThis.niivue.SHOW_RENDER.AUTO, sliceType: app.nv.sliceTypeMultiplanar };
  app.nv.drawScene = () => {};
  let strip = null;
  let inference = null;
  app.executor = {
    loadVolume: async () => {},
    runSynthStrip: async settings => { strip = settings; },
    runInference: async settings => { inference = settings; }
  };

  // Brain extraction on the CT's own grid hands the worker the density map that trims skull and air.
  const extraction = app.runBrainExtraction();
  await waitForMicrotaskCondition(() => strip, 'brain extraction must reach the worker');
  const header = globalThis.nifti.readHeader(strip.brainRangeBuffer);
  const range = new Uint8Array(globalThis.nifti.readImage(header, strip.brainRangeBuffer));
  assert.equal(range.length, hu.length);
  assert.ok(range.every((value, index) => value === (hu[index] === 34 ? 1 : 0)), 'only what can be brain by its density');
  app.handleStageData({ stage: 'brainmask', niftiData: new ArrayBuffer(8) });
  app.handleStepComplete('brainmask');
  await extraction;

  // The lesion seed comes from the CT model, with its own threshold and its terms in the log.
  const segmentation = app.runLesionSegmentation();
  await waitForMicrotaskCondition(() => inference, 'lesion segmentation must reach the worker');
  assert.deepEqual([inference.modelAssetId, inference.modelName, inference.modelBaseUrl, inference.threshold],
    ['calmar-ct-lesion-aisd', 'calmar-ct-lesion-aisd.onnx', 'https://example.test/models', 0.45]);
  assert.deepEqual(inference.preprocessing, { paddingMode: 'minimum' });
  assert.ok(app._messages.includes('Starting lesion segmentation with the CT model (Non-commercial research use, trained on AISD).'));
  app.handleStageData({ stage: 'segmentation', niftiData: new ArrayBuffer(8) });
  app.handleStepComplete('inference');
  await segmentation;
  assert.equal(app.maskOrigin, 'calmar-ct');
  app.overlapResult = null;
  const method = app.describeMethod();
  assert.match(method, /brain extraction of the head CT \(0 to 100 HU window; skull and air taken out of the mask by their density\) with SynthStrip/);
  assert.match(method, /an automatic lesion seed from the CALMaR CT model \(CT-test, Non-commercial research use, trained on AISD, 8-axis test-time augmentation\) on the head CT read through a 0 to 100 HU window, reviewed and confirmed by the user/);
  assert.doesNotMatch(method, /SynthStroke \(/, 'the T1 model is not named for a CT');

  // Once the CT is aligned, the mask is no longer on the CT's grid: nothing is trimmed a second time.
  app.structuralFile = { name: 'lnm-prealign-t1.nii', arrayBuffer: async () => new ArrayBuffer(8) };
  app.prealignSamplingAffine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  strip = null;
  const again = app.runBrainExtraction();
  await waitForMicrotaskCondition(() => strip, 'brain extraction must reach the worker again');
  assert.equal(strip.brainRangeBuffer, null);
  app.handleStageData({ stage: 'brainmask', niftiData: new ArrayBuffer(8) });
  app.handleStepComplete('brainmask');
  await again;

  // Clearing results restores the native CT so a rerun trims skull and air by density again.
  const restoreMock = useMockElements({ resultsSection: { classList: { add() {} } } });
  try {
    app.clearResults({ full: false });
  } finally {
    restoreMock();
  }
  assert.equal(app.structuralFile, standIn, 'clearResults restores native CT structuralFile');
  assert.equal(app.prealignSamplingAffine, null, 'clearResults resets prealign state');
  strip = null;
  const afterClear = app.runBrainExtraction();
  await waitForMicrotaskCondition(() => strip, 'brain extraction after clearResults must reach the worker');
  assert.ok(strip.brainRangeBuffer, 'CT density trim map is sent again after clearResults');
  app.handleStageData({ stage: 'brainmask', niftiData: new ArrayBuffer(8) });
  app.handleStepComplete('brainmask');
  await afterClear;

  // Advanced Auto seed mask on an un-prealigned native CT runs brain extraction and prealign before CT segmentation.
  {
    const order = [];
    const savedExtract = app.runBrainExtraction;
    const savedPrealign = app.prealignToMni160;
    const savedSegment = app.runLesionSegmentation;
    const savedReview = app.startLesionMaskReview;
    app.brainmaskFile = null;
    app.prealignSamplingAffine = null;
    app.structuralFile = standIn;
    app.nativeStructuralFile = standIn;
    app.runBrainExtraction = async () => { order.push('extract'); app.brainmaskFile = { name: 'bm.nii' }; };
    app.prealignToMni160 = async () => { order.push('prealign'); app.prealignSamplingAffine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]; };
    app.runLesionSegmentation = async () => { order.push('segment'); };
    app.startLesionMaskReview = async () => { order.push('review'); };
    await app.prepareLesionReview({ segment: true, diffusion: false });
    assert.deepEqual(order, ['extract', 'prealign', 'segment', 'review']);
    app.runBrainExtraction = savedExtract;
    app.prealignToMni160 = savedPrealign;
    app.runLesionSegmentation = savedSegment;
    app.startLesionMaskReview = savedReview;
  }

  // A T1 loaded afterwards goes back to the T1 model.
  await app.setStructural(t1File);
  assert.equal(app.structuralCt, null);
  assert.equal(app._messages.at(-1), 'Structural image ready: t1.nii');
  inference = null;
  const t1Segmentation = app.runLesionSegmentation();
  await waitForMicrotaskCondition(() => inference, 'lesion segmentation must reach the worker for the T1');
  assert.deepEqual([inference.modelAssetId, inference.modelName, inference.threshold], ['lnm-stroke-lesion', 'lnm-stroke-lesion.onnx', 0.4]);
  assert.ok(app._messages.includes('Starting lesion segmentation...'));
  app.handleStageData({ stage: 'segmentation', niftiData: new ArrayBuffer(8) });
  app.handleStepComplete('inference');
  await t1Segmentation;
  assert.equal(app.maskOrigin, 'synthstroke');

  // The file input reads a CT before it keeps it; a newer file in the input wins.
  const kept = [];
  app.readScanInput = async () => ctFile;
  await app.importInput('structural', [ctFile], file => { kept.push(file.name); });
  assert.deepEqual(kept, ['head_ct-window.nii']);
  app.readScanInput = async () => { app.beginImport('structural'); return ctFile; };
  await assert.rejects(app.importInput('structural', [ctFile], () => assert.fail('a replaced import keeps nothing')), { name: 'AbortError' });
  // Other inputs are not looked at: a lesion mask or a DWI is never turned into a CT stand-in.
  app.readScanInput = async () => ctFile;
  app.headCtStandIn = async () => assert.fail('only the structural input is read as CT');
  await app.importInput('dwi', [ctFile], file => { kept.push(file.name); });
  assert.deepEqual(kept, ['head_ct-window.nii', 'head.nii.gz']);

  // Automation prepare-lesion superseded by a newer UI structural import while decoding CT
  // must neither clear/overwrite the newer subject nor emit a discarded offset warning or fail status.
  {
    const { runOperation } = await import(pathToFileURL(path.join(ROOT, 'web/js/automation.js')).href);
    const autoApp = makeApp();
    autoApp.executor = { isRunning: () => false };
    let cleared = 0;
    let adopted = 0;
    let failed = 0;
    autoApp.clearResults = () => { cleared += 1; };
    autoApp.failStatus = () => { failed += 1; };
    const delayedOffset = new File([await offset.arrayBuffer()], 'offset.nii');
    const origBytes = delayedOffset.arrayBuffer.bind(delayedOffset);
    let releaseRead;
    delayedOffset.arrayBuffer = async () => {
      await new Promise(resolve => { releaseRead = resolve; });
      return origBytes();
    };
    const controller = new AbortController();
    const run = runOperation(
      autoApp,
      { inputs: { structural: [delayedOffset] }, signal: controller.signal, progress() {} },
      () => { assert.fail('superseded automation run must not execute work'); },
      () => { adopted += 1; },
      ({ inputs, assertCurrent }) => autoApp.headCtStandIn(inputs.structural[0], { assertCurrent })
    );
    await waitForMicrotaskCondition(() => releaseRead, 'automation read must start');
    autoApp.beginImport('structural');
    releaseRead();
    await assert.rejects(run, { name: 'AbortError' });
    assert.deepEqual({ cleared, adopted, failed, logs: autoApp._messages.length }, { cleared: 0, adopted: 0, failed: 0, logs: 0 });
  }
}

// ---- Test 8: worker-backed stages resolve only after their output arrives ----
{
  const app = makeApp();
  app.manifest = {
    modelAssets: [{
      id: 'lnm-synthstrip',
      sourceUrl: 'https://example.test/models/synthstrip.onnx',
      cacheKey: 'synthstrip-v1',
      supportStatus: 'supported'
    }]
  };
  app.structuralFile = { name: 't1.nii.gz', arrayBuffer: async () => new ArrayBuffer(8) };
  app.viewerController = { removeVolumeForStage: () => false, loadOverlay: async () => {} };
  const calls = [];
  app.executor = {
    loadVolume: async () => { calls.push('load'); },
    runSynthStrip: async () => { calls.push('run-synthstrip'); }
  };

  let settled = false;
  const promise = app.runBrainExtraction().then(() => { settled = true; });
  await waitForMicrotaskCondition(
    () => calls.includes('run-synthstrip'),
    'runBrainExtraction must dispatch SynthStrip before waiting for stageData'
  );
  assert.equal(settled, false,
    'runBrainExtraction must not resolve before brainmask stageData arrives');
  assert.deepEqual(calls, ['load', 'run-synthstrip']);

  app.handleStageData({
    stage: 'brainmask',
    niftiData: new ArrayBuffer(8),
    description: 'synthetic brainmask'
  });
  await Promise.resolve();
  assert.equal(settled, false,
    'runBrainExtraction must also wait for brainmask step-complete after stageData');
  app.handleStepComplete('brainmask');
  await promise;
  assert.equal(settled, true,
    'runBrainExtraction must resolve after brainmask stageData and step-complete arrive');
  assert.ok(app.brainmaskFile, 'brainmaskFile must be populated before the stage resolves');
}

// ---- Test 9: registration resolves only after the worker register step completes ----
{
  const app = makeApp();
  app.manifest = {
    modelAssets: [{
      id: 'lnm-synthmorph-mni',
      sourceUrl: 'https://example.test/models/lnm-synthmorph-mni.onnx',
      filename: 'models/lnm-synthmorph-mni.onnx',
      cacheKey: 'synthmorph-v1',
      supportStatus: 'supported',
      inputShape: [1, 48, 48, 64, 1],
      svfShape: [1, 24, 24, 32, 3],
      browserRuntime: {
        inputDims: [48, 48, 64],
        svfDims: [24, 24, 32],
        executionProviders: ['wasm']
      }
    }],
    atlasAssets: [{
      id: 'lnm-mni160',
      sourceUrl: 'https://example.test/templates/lnm-mni160.nii.gz',
      cacheKey: 'mni160-v1',
      supportStatus: 'supported'
    }]
  };
  globalThis.nifti = niftiModule.default || niftiModule;
  app.structuralFile = { name: 'lnm-prealign-t1.nii', arrayBuffer: async () => new ArrayBuffer(8) };
  app.brainmaskFile = makeNiftiFile('lnm-prealign-brainmask.nii', writeNifti1(
    new Uint8Array([1, 0, 1, 0, 0, 1, 0, 1]),
    {
      dims: [2, 2, 2],
      spacing: [1, 1, 1],
      affine: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
      description: 'registration brain mask'
    }
  ));
  let registrationSettings = null;
  app.executor = {
    loadVolume: async () => {},
    runRegistration: async (settings) => { registrationSettings = settings; }
  };

  let settled = false;
  const promise = app.runRegistration().then(() => { settled = true; });
  await waitForMicrotaskCondition(
    () => registrationSettings !== null,
    'runRegistration must dispatch worker registration before waiting for step-complete'
  );
  assert.equal(settled, false,
    'runRegistration must not resolve before register step-complete arrives');
  assert.deepEqual(registrationSettings.executionProviders, ['wasm']);
  assert.deepEqual(registrationSettings.brainMaskDims, [2, 2, 2],
    'runRegistration must pass the prealigned brain-mask dimensions to the worker');
  assert.equal(registrationSettings.brainMaskBuffer.byteLength, 8,
    'runRegistration must pass a compact binary brain mask to the worker');

  app.handleStepComplete('register');
  await promise;
  assert.equal(settled, true,
    'runRegistration must resolve after register step-complete arrives');
}

// ---- Test 10: lesion segmentation waits for output and inference completion ----
{
  const app = makeApp();
  app.manifest = {
    modelAssets: [{
      id: 'lnm-stroke-lesion',
      sourceUrl: 'https://example.test/models/lnm-stroke-lesion.onnx',
      cacheKey: 'stroke-v1',
      supportStatus: 'supported',
      patchSize: [128, 128, 128],
      probabilityThreshold: 0.4,
      minComponentSize: 30,
      overlap: 0.25,
      testTimeAugmentation: true,
      preprocessing: {}
    }]
  };
  const calls = [];
  const nativeStructural = { name: 'native-t1.nii' };
  const prealignedStructural = { name: 'lnm-prealign-t1.nii', arrayBuffer: async () => new ArrayBuffer(8) };
  app.structuralFile = prealignedStructural;
  app.nativeStructuralFile = nativeStructural;
  app.viewerBaseFile = prealignedStructural;
  app.viewerLayerVisibility.brainmask = true;
  app.nv.opts = {
    multiplanarShowRender: globalThis.niivue.SHOW_RENDER.AUTO,
    sliceType: app.nv.sliceTypeMultiplanar
  };
  app.nv.sliceTypeRender = 7;
  app.nv.drawScene = () => { calls.push('draw-scene'); };
  app.viewerController = {
    clearVolumes: () => { calls.push('clear-volumes'); },
    removeVolumeForStage: () => false,
    loadOverlay: async () => {},
    setStageVisible: (stage, visible) => { calls.push(`visible:${stage}:${visible}`); }
  };
  app.loadViewerBaseVolume = async (file, options) => {
    calls.push(`base:${file.name}`);
    app.viewerBaseFile = file;
    app._lastBaseOptions = options;
  };
  let inferenceSettings = null;
  app.executor = {
    loadVolume: async () => { calls.push('load'); },
    runInference: async (settings) => { calls.push('run-inference'); inferenceSettings = settings; }
  };

  let settled = false;
  const promise = app.runLesionSegmentation().then(() => { settled = true; });
  await waitForMicrotaskCondition(
    () => calls.includes('run-inference'),
    'runLesionSegmentation must dispatch inference before waiting for stageData'
  );
  assert.equal(settled, false,
    'runLesionSegmentation must not resolve before segmentation output arrives');
  assert.equal(app.viewerLayerVisibility.brainmask, false,
    'runLesionSegmentation must hide the prealign brain-mask overlay while inference runs');
  assert.equal(app.nv.opts.multiplanarShowRender, globalThis.niivue.SHOW_RENDER.NEVER,
    'runLesionSegmentation must hide the 3D render tile while inference runs');
  assert.equal(app.viewerBaseFile, nativeStructural,
    'runLesionSegmentation must switch the display back to the native T1 while inference runs');
  assert.ok(calls.indexOf('base:native-t1.nii') > -1 && calls.indexOf('base:native-t1.nii') < calls.indexOf('load'),
    'native T1 display must be prepared before the worker loads the prealigned inference input');
  app.handleStageData({
    stage: 'segmentation',
    niftiData: new ArrayBuffer(8),
    description: 'synthetic segmentation'
  });
  await Promise.resolve();
  assert.equal(settled, false,
    'runLesionSegmentation must also wait for inference step-complete after stageData');
  app.handleStepComplete('inference');
  await promise;
  assert.equal(settled, true,
    'runLesionSegmentation must resolve after segmentation stageData and step-complete arrive');
  assert.ok(app.autoLesionSeedFile, 'autoLesionSeedFile must be populated before the stage resolves');
  assert.equal(app.lesionMaskFile, null,
    'automatic segmentation is only a seed; confirmed manual review populates lesionMaskFile');
  // Test-time augmentation must be enabled so reflection-unstable false
  // positives (notably in-brain cerebellum/posterior-fossa clusters) are
  // averaged out; overlap stays at the manifest-configured 0.25.
  assert.equal(inferenceSettings.testTimeAugmentation, true,
    'lesion segmentation must dispatch with test-time augmentation enabled to suppress cerebellum false positives');
  assert.equal(inferenceSettings.overlap, 0.25,
    'lesion segmentation sliding-window overlap must follow the manifest (0.25)');
}

// ---- Test 10b: auto structural pipeline pauses at manual mask review ----
{
  const app = makeApp();
  const calls = [];
  app.structuralFile = { name: 'subject-t1.nii' };
  app.runBrainExtraction = async () => { calls.push('brain'); };
  app.prealignToMni160 = async () => { calls.push('prealign'); };
  app.runLesionSegmentation = async () => {
    calls.push('segment');
    app.autoLesionSeedFile = { name: 'auto-seed.nii' };
  };
  app.startLesionMaskReview = async () => {
    calls.push('review');
    app.maskReviewActive = true;
  };
  app.runRegistration = async () => { calls.push('register'); };
  app.applyRegistrationToLesion = async () => { calls.push('warp'); };
  app.selectedPipeline = {
    id: 'auto-with-review',
    displayName: 'Auto With Review',
    stages: [
      { id: 'brain', module: 'brain-extraction', required: true },
      { id: 'prealign', module: 'prealign', required: true },
      { id: 'seed', module: 'inference-pipeline', required: true },
      { id: 'register', module: 'registration', required: true }
    ]
  };

  await app.runFullPipeline();

  assert.deepEqual(calls, ['brain', 'prealign', 'segment', 'review'],
    'auto pipeline must stop after loading the editable lesion seed');
  assert.equal(app._pendingMaskResume?.nextStageIndex, 3,
    'paused pipeline must remember the stage after editable-seed review');
  assert.equal(app.maskReviewActive, true,
    'mask review must be active after the auto seed is created');
  assert.ok(app._messages.includes('Pipeline paused for manual lesion-mask review.'),
    'pause must be visible to the user');
}

// ---- Test 10c: blank review path starts an editable native-space mask ----
{
  const app = makeApp();
  const loaded = [];
  let blankStarts = 0;
  let seedLoads = 0;
  const toolCalls = [];
  app.nativeStructuralFile = { name: 'native-t1.nii' };
  app.nativeStructuralInfo = {
    dims: [2, 2, 2],
    affine: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1]
    ]
  };
  app.viewerController = {
    loadBaseVolume: async (file, opts) => { loaded.push({ file, opts }); }
  };
  app.maskDrawingController = {
    hasDrawing: true,
    startBlank: () => { blankStarts += 1; },
    loadSeedFile: async () => { seedLoads += 1; },
    ensureDrawing: () => {},
    setTool: (tool) => { toolCalls.push(tool); }
  };

  const seed = await app.startLesionMaskReview({ blank: true });

  assert.equal(seed, null,
    'blank review should not create a projected seed file');
  assert.equal(blankStarts, 1,
    'blank review must create a new editable drawing');
  assert.equal(seedLoads, 0,
    'blank review must not load a seed drawing');
  assert.equal(loaded[0].file.name, 'native-t1.nii',
    'blank review must render the native T1 as the drawing base');
  assert.equal(app.maskReviewActive, true,
    'blank review must activate mask-review mode');
  assert.equal(app.lesionMaskConfirmed, false,
    'blank review must require explicit confirmation');
  assert.deepEqual(toolCalls, ['paint'],
    'blank review must leave the drawing controller in paint mode');
}

// ---- Test 10c.1: advanced Manual mask choice starts blank review ----
{
  const app = makeApp();
  const listeners = {};
  const restoreDocument = useMockElements({
    startManualMaskButton: {
      addEventListener: (eventName, handler) => { listeners[`startManualMaskButton:${eventName}`] = handler; }
    }
  });
  let requestedOptions = null;
  app.startLesionMaskReview = async (options) => { requestedOptions = options; };

  try {
    app.bindEvents();
    assert.equal(typeof listeners['startManualMaskButton:click'], 'function',
      'advanced Manual mask button must bind a click handler');
    listeners['startManualMaskButton:click']();
    await waitForMicrotaskCondition(
      () => requestedOptions !== null,
      'advanced Manual mask button must call startLesionMaskReview'
    );
    assert.deepEqual(requestedOptions, { blank: true },
      'advanced Manual mask button must start a blank editable lesion mask');
  } finally {
    restoreDocument();
  }
}

// ---- Test 10c.2: advanced Upload mask choice opens native-mask review ----
{
  const app = makeApp();
  const listeners = {};
  let clickCount = 0;
  const manualMaskInput = {
    files: [],
    value: 'stale',
    click: () => { clickCount += 1; },
    addEventListener: (eventName, handler) => { listeners[`manualMaskFileInput:${eventName}`] = handler; }
  };
  const restoreDocument = useMockElements({
    manualMaskFileInput: manualMaskInput,
    uploadManualMaskButton: {
      addEventListener: (eventName, handler) => { listeners[`uploadManualMaskButton:${eventName}`] = handler; }
    },
    uploadReviewMaskButton: {
      addEventListener: (eventName, handler) => { listeners[`uploadReviewMaskButton:${eventName}`] = handler; }
    }
  });
  const uploaded = { name: 'native-lesion-mask.nii' };
  let requestedFile = null;
  app.startUploadedLesionMaskReview = async (file) => { requestedFile = file; };

  try {
    app.bindEvents();
    assert.equal(typeof listeners['uploadManualMaskButton:click'], 'function',
      'advanced Upload mask button must bind a click handler');
    listeners['uploadManualMaskButton:click']();
    assert.equal(clickCount, 1,
      'advanced Upload mask button must open the hidden file input');
    assert.equal(typeof listeners['uploadReviewMaskButton:click'], 'function',
      'review-toolbar Upload button must bind a click handler');
    listeners['uploadReviewMaskButton:click']();
    assert.equal(clickCount, 2,
      'review-toolbar Upload button must open the same hidden file input');
    assert.equal(typeof listeners['manualMaskFileInput:change'], 'function',
      'manual mask file input must bind a change handler');
    manualMaskInput.files = [uploaded];
    listeners['manualMaskFileInput:change']({ target: manualMaskInput });
    await waitForMicrotaskCondition(
      () => requestedFile === uploaded,
      'manual mask upload must call startUploadedLesionMaskReview with the chosen file'
    );
    await waitForMicrotaskCondition(
      () => manualMaskInput.value === '',
      'manual mask upload must reset the input so the same file can be selected again'
    );
  } finally {
    restoreDocument();
  }
}

// ---- Test 10c.2b: invalid manual mask upload names the rejected file ----
{
  const app = makeApp();
  const listeners = {};
  const manualMaskInput = {
    files: [],
    value: 'bad',
    click: () => {},
    addEventListener: (eventName, handler) => { listeners[`manualMaskFileInput:${eventName}`] = handler; }
  };
  const restoreDocument = useMockElements({
    manualMaskFileInput: manualMaskInput
  });
  const uploaded = { name: 'notes.txt' };
  app.readScanInput = async () => uploaded;
  app.startUploadedLesionMaskReview = async () => {
    throw new Error('Input is not a NIfTI file');
  };

  try {
    app.bindEvents();
    manualMaskInput.files = [uploaded];
    listeners['manualMaskFileInput:change']({ target: manualMaskInput });
    await waitForMicrotaskCondition(
      () => /notes\.txt/.test(app._messages.at(-1) || ''),
      'manual mask upload error must name the rejected file'
    );
    assert.match(app._messages.at(-1), /\.nii or \.nii\.gz/,
      'manual mask upload error must tell users the expected NIfTI formats');
    assert.equal(manualMaskInput.value, '',
      'manual mask upload failure must still reset the input');
  } finally {
    restoreDocument();
  }
}

// ---- Test 10c.3: uploaded native masks are not shifted by prealign affine ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const nativeDims = [4, 4, 4];
  const nativeAffine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  const prealignSamplingAffine = [
    [1, 0, 0, -1],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  const flatten = (affine) => [
    affine[0][0], affine[0][1], affine[0][2], affine[0][3],
    affine[1][0], affine[1][1], affine[1][2], affine[1][3],
    affine[2][0], affine[2][1], affine[2][2], affine[2][3]
  ];
  const mask = new Uint8Array(64);
  mask[2 + 1 * 4 + 1 * 16] = 1;
  const uploaded = tagSpatialFile(makeNiftiFile('native-lesion-mask.nii', writeNifti1(mask, {
    dims: nativeDims,
    spacing: [1, 1, 1],
    affine: flatten(nativeAffine),
    description: 'synthetic uploaded native lesion'
  })), {
    space: VOLUME_SPACES.NATIVE_T1,
    role: 'lesion-seed',
    sourceStage: 'mask-upload',
    dims: nativeDims,
    affine: nativeAffine
  });
  app.nativeStructuralInfo = {
    dims: nativeDims,
    affine: nativeAffine
  };
  app.prealignSamplingAffine = prealignSamplingAffine;
  app.fixedMni160Info = {
    dims: nativeDims,
    affine: [
      [1, 0, 0, -4],
      [0, 1, 0, -4],
      [0, 0, 1, -4],
      [0, 0, 0, 1]
    ],
    spacing: [1, 1, 1]
  };

  const projected = await app.resampleSeedMaskToNative(uploaded);
  const decoded = decodeNiftiForTest(await projected.arrayBuffer());

  assert.equal(decoded.data[2 + 1 * 4 + 1 * 16], 1,
    'native uploaded masks must keep their native voxel location during review');
  assert.equal(decoded.data[1 + 1 * 4 + 1 * 16], 0,
    'native uploaded masks must not be projected through the prealign sampling affine');
}

// ---- Test 10c.4: uploaded mask files are tagged as editable native seeds ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const mask = new Uint8Array(8);
  mask[3] = 1;
  const nativeAffine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  const uploaded = makeNiftiFile('uploaded-native-mask.nii', writeNifti1(mask, {
    dims: [2, 2, 2],
    spacing: [1, 1, 1],
    affine: [
      nativeAffine[0][0], nativeAffine[0][1], nativeAffine[0][2], nativeAffine[0][3],
      nativeAffine[1][0], nativeAffine[1][1], nativeAffine[1][2], nativeAffine[1][3],
      nativeAffine[2][0], nativeAffine[2][1], nativeAffine[2][2], nativeAffine[2][3]
    ],
    description: 'synthetic uploaded mask'
  }));
  app.structuralFile = { name: 'native-t1.nii' };
  let reviewOptions = null;
  app.startLesionMaskReview = async (options) => {
    reviewOptions = options;
    return { name: 'projected-seed.nii' };
  };

  const result = await app.startUploadedLesionMaskReview(uploaded);
  const meta = getSpatialMetadata(uploaded);

  assert.equal(result.name, 'projected-seed.nii',
    'uploaded mask review must return the projected editable seed');
  assert.equal(reviewOptions.seedFile, uploaded,
    'uploaded mask review must use the uploaded mask as the review seed');
  assert.equal(meta.space, VOLUME_SPACES.NATIVE_T1,
    'uploaded masks must be tagged as native T1 seeds');
  assert.deepEqual(meta.dims, [2, 2, 2],
    'uploaded mask metadata must carry decoded dimensions for viewer-space checks');
  assert.equal(meta.sourceStage, 'mask-upload',
    'uploaded mask metadata must record the mask-upload source stage');
}

// ---- Test 10c.5: mask-review starts with the brain mask off ----
{
  const affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  const makeTagged = (name, space) => tagSpatialFile({ name }, {
    space,
    dims: [2, 2, 2],
    affine
  });
  const runReview = async () => {
    const app = makeApp();
    const calls = [];
    const nativeT1 = makeTagged('native-t1.nii', VOLUME_SPACES.NATIVE_T1);
    const nativeMask = makeTagged('native-brainmask.nii', VOLUME_SPACES.NATIVE_T1);
    const prealignT1 = makeTagged('lnm-prealign-t1.nii', VOLUME_SPACES.MNI160);
    const prealignMask = makeTagged('lnm-prealign-brainmask.nii', VOLUME_SPACES.MNI160);
    app.nativeStructuralFile = nativeT1;
    app.structuralFile = prealignT1;
    app.nativeBrainmaskFile = nativeMask;
    app.brainmaskFile = prealignMask;
    app.viewerLayerVisibility.brainmask = true;
    app.nv.opts = {
      multiplanarShowRender: globalThis.niivue.SHOW_RENDER.AUTO,
      sliceType: app.nv.sliceTypeMultiplanar
    };
    app.nv.sliceTypeRender = 7;
    app.nv.drawScene = () => calls.push({ type: 'drawScene' });
    app.ensureNativeStructuralInfo = async () => {};
    app.loadViewerBaseVolume = async (file, options) => {
      calls.push({ type: 'base', file, options });
      app.viewerBaseFile = file;
    };
    app.resampleSeedMaskToNative = async () => null;
    app.refreshViewerLayerControls = () => {};
    app.refreshMaskDrawingControls = () => {};
    app.viewerController = {
      clearVolumes: () => calls.push({ type: 'clearVolumes' }),
      getVolumeIndexForStage: () => null,
      removeVolumeForStage: () => false,
      loadOverlay: async (file, colormap, opacity, options) => {
        calls.push({ type: 'overlay', file, colormap, opacity, options });
      }
    };
    app.maskDrawingController = {
      hasDrawing: true,
      startBlank: () => calls.push({ type: 'blank' }),
      ensureDrawing: () => calls.push({ type: 'ensureDrawing' }),
      setTool: tool => calls.push({ type: 'tool', tool }),
      setVisible: visible => calls.push({ type: 'drawingVisible', visible })
    };

    await app.startLesionMaskReview({ blank: true });
    return { app, calls, nativeT1, nativeMask, prealignMask };
  };

  const reviewRun = await runReview();
  assert.equal(reviewRun.calls[0].type, 'clearVolumes',
    'mask review must clear the previous viewer stack before loading the native review base');
  const baseCall = reviewRun.calls.find(call => call.type === 'base');
  assert.equal(baseCall.file, reviewRun.nativeT1,
    'mask review must display the native T1 as the viewer base');
  assert.equal(reviewRun.app.viewerLayerVisibility.brainmask, false,
    'mask review must force the Brain mask layer off by default');
  assert.equal(reviewRun.app.nv.opts.multiplanarShowRender, globalThis.niivue.SHOW_RENDER.NEVER,
    'mask review must hide NiiVue 3D render tile even in multiplanar mode');
  assert.equal(reviewRun.app._preMaskReviewMultiplanarShowRender, globalThis.niivue.SHOW_RENDER.AUTO,
    'mask review must remember the prior 3D render-tile setting');
  assert.equal(reviewRun.calls.some(call => call.type === 'overlay'), false,
    'mask review must not display a brain-mask overlay by default');
  assert.equal(reviewRun.app.getBrainmaskFileForActiveViewer(), reviewRun.nativeMask,
    'manual re-enable in review mode must still use the native brain mask, not the prealigned mask');
  assert.notEqual(reviewRun.app.getBrainmaskFileForActiveViewer(), reviewRun.prealignMask,
    'manual re-enable in review mode must not select the prealigned MNI brain mask');
  reviewRun.app.setMaskReview3DRenderEnabled(true);
  assert.equal(reviewRun.app.nv.opts.multiplanarShowRender, globalThis.niivue.SHOW_RENDER.AUTO,
    'leaving mask review must restore the previous 3D render-tile setting');
  assert.equal(reviewRun.app._preMaskReviewMultiplanarShowRender, null,
    'leaving mask review must clear the saved render-tile setting');
}

// ---- Test 10c.6: mask-review banner is visible while toolbar owns actions ----
{
  const app = makeApp();
  const bannerClassList = makeClassList(['hidden']);
  const toolbarClassList = makeClassList(['hidden']);
  const banner = { classList: bannerClassList };
  const toolbar = { classList: toolbarClassList };
  const confirmButton = { disabled: true };
  const uploadReviewButton = { disabled: true };
  const downloadEditedButton = { disabled: true };
  const status = { textContent: '' };
  const restoreDocument = useMockElements({
    maskApprovalBanner: banner,
    maskDrawingToolbar: toolbar,
    confirmLesionMaskButton: confirmButton,
    uploadReviewMaskButton: uploadReviewButton,
    downloadEditedLesionMaskButton: downloadEditedButton,
    maskReviewStatus: status
  });
  app.nativeStructuralFile = { name: 'native-t1.nii' };
  app.maskReviewActive = true;
  app.maskDrawingController = { hasDrawing: true };

  try {
    app.refreshMaskDrawingControls();
    assert.equal(bannerClassList.contains('hidden'), false,
      'mask approval banner must be visible while mask review is active');
    assert.equal(toolbarClassList.contains('hidden'), false,
      'drawing toolbar must remain visible while mask review is active');
    assert.equal(confirmButton.disabled, false,
      'toolbar confirm button must be enabled during mask review');
    assert.equal(uploadReviewButton.disabled, false,
      'toolbar upload button must be enabled during mask review');
    assert.equal(downloadEditedButton.disabled, false,
      'toolbar download button must be enabled when a drawing exists');
    assert.equal(status.textContent, 'Review lesion mask',
      'mask-review status must describe the active review state');

    app.maskReviewActive = false;
    app.lesionMaskConfirmed = true;
    app.refreshMaskDrawingControls();
    assert.equal(bannerClassList.contains('hidden'), true,
      'mask approval banner must hide after approval');
    assert.equal(uploadReviewButton.disabled, true,
      'toolbar upload button must disable after review ends');
    assert.equal(status.textContent, 'Mask confirmed',
      'mask-review status must report confirmation after approval');
  } finally {
    restoreDocument();
  }
}

// ---- Test 10c.7: mask-review toolbar buttons own confirm/download actions ----
{
  const app = makeApp();
  const listeners = {};
  const restoreDocument = useMockElements({
    confirmLesionMaskButton: {
      addEventListener: (eventName, handler) => { listeners[`confirmLesionMaskButton:${eventName}`] = handler; }
    },
    downloadEditedLesionMaskButton: {
      addEventListener: (eventName, handler) => { listeners[`downloadEditedLesionMaskButton:${eventName}`] = handler; }
    }
  });
  let confirmCalls = 0;
  let downloadCalls = 0;
  app.confirmLesionDrawing = async (options) => {
    confirmCalls += 1;
    assert.deepEqual(options, { resumePipeline: true },
      'toolbar confirmation must resume the paused pipeline');
  };
  app.downloadEditedLesionMask = async () => { downloadCalls += 1; };

  try {
    app.bindMaskDrawingControls();
    assert.equal(typeof listeners['confirmLesionMaskButton:click'], 'function',
      'toolbar confirm button must bind a click handler');
    assert.equal(typeof listeners['downloadEditedLesionMaskButton:click'], 'function',
      'toolbar download button must bind a click handler');
    listeners['confirmLesionMaskButton:click']();
    listeners['downloadEditedLesionMaskButton:click']();
    await waitForMicrotaskCondition(() => confirmCalls === 1,
      'toolbar confirm button must call confirmLesionDrawing');
    await waitForMicrotaskCondition(() => downloadCalls === 1,
      'toolbar download button must call downloadEditedLesionMask');
  } finally {
    restoreDocument();
  }
}

// ---- Test 10d: confirming a native drawing writes fixed-header MNI160 mask ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const nativeDims = [4, 4, 4];
  const nativeAffine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  const prealignSamplingAffine = [
    [1, 0, 0, -1],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  const fixedMniAffine = [
    [1, 0, 0, -4],
    [0, 1, 0, -4],
    [0, 0, 1, -4],
    [0, 0, 0, 1]
  ];
  const nativeMask = new Uint8Array(64);
  nativeMask[2 + 1 * 4 + 1 * 16] = 1;
  let closeOptions = null;
  let asyncExportCalls = 0;
  let resumed = false;
  const toolbarClassList = makeClassList();
  const toolbar = { classList: toolbarClassList };
  const confirmButton = { disabled: false };
  const downloadEditedButton = { disabled: false };
  const status = { textContent: '' };
  const downloadButton = { disabled: true };
  const restoreDocument = useMockElements({
    maskDrawingToolbar: toolbar,
    confirmLesionMaskButton: confirmButton,
    downloadEditedLesionMaskButton: downloadEditedButton,
    maskReviewStatus: status,
    downloadLesionMaskButton: downloadButton
  });
  app.maskDrawingController = {
    hasDrawing: true,
    copyNativeDrawingBitmap: () => new Uint8Array(nativeMask),
    exportDrawingFile: async () => { asyncExportCalls += 1; },
    close: (options) => { closeOptions = options; }
  };
  app.nativeStructuralInfo = {
    dims: nativeDims,
    affine: nativeAffine,
    spacing: [1, 1, 1]
  };
  app.prealignSamplingAffine = prealignSamplingAffine;
  app.fixedMni160Info = {
    dims: nativeDims,
    affine: fixedMniAffine,
    spacing: [1, 1, 1]
  };
  app.resumePipelineAfterMaskConfirmation = async () => { resumed = true; };
  app.overlapResult = { summary: { networks: [{ network: 'previous mask' }] } };
  app.networkMapData = new Float32Array(8);

  let confirmed;
  let decoded;
  try {
    confirmed = await app.confirmLesionDrawing({ resumePipeline: true });
    decoded = decodeNiftiForTest(await confirmed.arrayBuffer());
  } finally {
    restoreDocument();
  }

  assert.equal(asyncExportCalls, 0,
    'confirming must use the active drawing bitmap, not NiiVue saveImage export');
  assert.equal(app.confirmedNativeLesionFile.name, 'lnm-lesion-edited-native.nii',
    'confirmed native drawing must be kept for download/edit provenance');
  const confirmedNative = decodeNiftiForTest(await app.confirmedNativeLesionFile.arrayBuffer());
  assert.deepEqual(confirmedNative.dims, nativeDims,
    'confirmed native drawing must be a non-empty native-space NIfTI');
  assert.equal(confirmedNative.data[2 + 1 * 4 + 1 * 16], 1,
    'confirmed native drawing file must contain the accepted drawing voxels');
  assert.equal(app.lesionMaskFile, confirmed,
    'confirmed MNI160 mask must become the downstream lesionMaskFile');
  assert.equal(app.lesionMaskConfirmed, true,
    'confirming must mark the lesion mask as user-approved');
  assert.equal(app.maskReviewActive, false,
    'confirming must leave mask-review mode');
  assert.equal(app.overlapResult, null,
    'confirming a new mask must drop the overlap computed from the previous mask');
  assert.equal(app.networkMapData, null,
    'confirming a new mask must drop the network map computed from the previous mask');
  assert.deepEqual(closeOptions, { clearDrawing: true },
    'confirming must clear the accepted NiiVue drawing overlay');
  assert.equal(toolbarClassList.contains('hidden'), true,
    'confirming must hide the mask-review toolbar');
  assert.equal(resumed, true,
    'confirming from the paused pipeline must resume analysis');
  assert.deepEqual(decoded.dims, nativeDims,
    'confirmed mask must use the fixed MNI160 dimensions');
  assertAffineClose(decoded.header.affine, fixedMniAffine,
    'confirmed mask header must use the fixed MNI160 affine');
  assert.equal(decoded.data[3 + 1 * 4 + 1 * 16], 1,
    'native drawing must be resampled through the saved prealign sampling affine');
  assert.equal(decoded.data[2 + 1 * 4 + 1 * 16], 0,
    'native drawing must not be copied directly onto the MNI160 grid');
}

// ---- Test 10d.1: confirming swaps drawing mode for native mask overlay ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const nativeDims = [4, 4, 4];
  const nativeAffine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  const fixedMniAffine = [
    [1, 0, 0, -4],
    [0, 1, 0, -4],
    [0, 0, 1, -4],
    [0, 0, 0, 1]
  ];
  const nativeMask = new Uint8Array(64);
  nativeMask[2 + 1 * 4 + 1 * 16] = 1;
  const nativeT1 = tagSpatialFile({ name: 'native-t1.nii' }, {
    space: VOLUME_SPACES.NATIVE_T1,
    role: 'structural',
    dims: nativeDims,
    affine: nativeAffine
  });
  const baseLoads = [];
  const overlayLoads = [];
  let closeOptions = null;
  app.nativeStructuralFile = nativeT1;
  app.structuralFile = tagSpatialFile({ name: 'lnm-prealign-t1.nii' }, {
    space: VOLUME_SPACES.MNI160,
    role: 'structural',
    dims: nativeDims,
    affine: fixedMniAffine
  });
  app.viewerBaseFile = app.structuralFile;
  app.viewerController = {
    loadBaseVolume: async (file, options) => { baseLoads.push({ file, options }); },
    removeVolumeForStage: () => false,
    loadOverlay: async (file, colormap, opacity, options) => {
      overlayLoads.push({ file, colormap, opacity, options });
    }
  };
  app.maskDrawingController = {
    hasDrawing: true,
    copyNativeDrawingBitmap: () => new Uint8Array(nativeMask),
    close: (options) => { closeOptions = options; }
  };
  app.nativeStructuralInfo = {
    dims: nativeDims,
    affine: nativeAffine,
    spacing: [1, 1, 1]
  };
  app.prealignSamplingAffine = nativeAffine;
  app.fixedMni160Info = {
    dims: nativeDims,
    affine: fixedMniAffine,
    spacing: [1, 1, 1]
  };

  await app.confirmLesionDrawing({ resumePipeline: false });

  assert.deepEqual(closeOptions, { clearDrawing: true },
    'confirming must clear the accepted editable drawing');
  assert.equal(baseLoads.at(-1).file, nativeT1,
    'confirming must restore the native anatomical scan as the viewer base');
  assert.equal(overlayLoads.at(-1).file, app.confirmedNativeLesionFile,
    'confirming must load the confirmed native lesion mask as the visible overlay');
  assert.equal(overlayLoads.at(-1).colormap, LESION_MASK_COLORMAP_ID,
    'confirmed native lesion overlay must use the lesion mask colormap');
  assert.deepEqual(overlayLoads.at(-1).options, { stage: 'segmentation', visible: true },
    'confirmed native lesion overlay must be tracked by the lesion layer toggle');
  assert.equal(app.getLesionFileForActiveViewer(), app.confirmedNativeLesionFile,
    'native viewer lesion layer must prefer the confirmed native mask over the MNI160 computation mask');
}

// ---- Test 10d.2: active mask-review download exports drawing bytes ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const nativeDims = [2, 2, 2];
  const nativeAffine = [
    [1.5, 0, 0, 0],
    [0, 2, 0, 0],
    [0, 0, 2.5, 0],
    [0, 0, 0, 1]
  ];
  const drawing = new Uint8Array(8);
  drawing[3] = 1;
  const anchor = {
    href: '',
    download: '',
    clicked: 0,
    removed: 0,
    click() { this.clicked += 1; },
    remove() { this.removed += 1; }
  };
  let copyDrawingCalls = 0;
  let asyncExportCalls = 0;
  let downloadDrawingCalls = 0;
  const appended = [];
  const originalCreateElement = globalThis.document.createElement;
  const originalBody = globalThis.document.body;
  const originalFetch = globalThis.fetch;
  const originalShowSaveFilePicker = globalThis.showSaveFilePicker;
  let postedUrl = '';
  let postedOptions = null;
  let anchorCreations = 0;
  let pickerCalls = 0;
  globalThis.document.createElement = (tagName) => {
    anchorCreations += 1;
    assert.equal(tagName, 'a',
      'edited mask download must create an anchor element');
    return anchor;
  };
  globalThis.document.body = {
    appendChild: (child) => { appended.push(child); }
  };
  globalThis.fetch = async (url, options) => {
    postedUrl = String(url);
    postedOptions = options;
    return {
      ok: true,
      status: 201,
      async json() {
        return {
          url: '/__lnm_downloads/test-token/lnm-lesion-edited-native.nii',
          byteLength: 360
        };
      }
    };
  };
  globalThis.showSaveFilePicker = async () => {
    pickerCalls += 1;
    throw new Error('showSaveFilePicker must not be used for mask downloads');
  };
  app.nativeStructuralInfo = {
    dims: nativeDims,
    affine: nativeAffine,
    spacing: [1.5, 2, 2.5]
  };
  app.maskDrawingController = {
    hasDrawing: true,
    copyNativeDrawingBitmap: () => {
      copyDrawingCalls += 1;
      return new Uint8Array(drawing);
    },
    exportDrawingFile: async () => { asyncExportCalls += 1; },
    downloadDrawing: async () => { downloadDrawingCalls += 1; }
  };

  try {
    await app.downloadEditedLesionMask();
  } finally {
    globalThis.document.createElement = originalCreateElement;
    globalThis.document.body = originalBody;
    globalThis.fetch = originalFetch;
    if (originalShowSaveFilePicker === undefined) delete globalThis.showSaveFilePicker;
    else globalThis.showSaveFilePicker = originalShowSaveFilePicker;
  }

  assert.equal(copyDrawingCalls, 1,
    'active review download must synchronously copy the current drawing bitmap');
  assert.equal(asyncExportCalls, 0,
    'active review download must not await NiiVue saveImage before creating the download');
  assert.equal(postedOptions.method, 'POST',
    'active review download must stage native mask bytes on the local dev server');
  assert.equal(postedOptions.headers['Content-Type'], 'application/octet-stream',
    'active review download must post raw mask bytes');
  assert.equal(postedOptions.headers['X-LNM-Filename'], 'lnm-lesion-edited-native.nii',
    'active review download must preserve the edited mask filename on the local route');
  assert.equal(postedOptions.headers['X-LNM-Stage-Only'], '1',
    'active review download must stage bytes for a normal browser download instead of writing to ~/Downloads');
  assert.match(postedUrl, /^http:\/\/localhost:8080\/__lnm_downloads\/.+\/lnm-lesion-edited-native\.nii$/,
    'active review download must use the localhost download route');
  const postedBytes = postedOptions.body;
  assert.equal(postedBytes.byteLength, 360,
    'active review download must post the full native NIfTI byte length');
  const postedBuffer = postedBytes.buffer.slice(
    postedBytes.byteOffset,
    postedBytes.byteOffset + postedBytes.byteLength
  );
  const downloaded = decodeNiftiForTest(postedBuffer);
  assert.deepEqual(downloaded.dims, nativeDims,
    'active review download must write the native T1 dimensions');
  assertAffineClose(downloaded.header.affine, nativeAffine,
    'active review download must write the native T1 affine');
  assert.equal(downloaded.data[3], 1,
    'active review download must contain the edited drawing voxels');
  assert.equal(pickerCalls, 0,
    'active review download must not use File System Access save picker APIs');
  assert.equal(anchorCreations, 1,
    'active review download must create one normal HTTP download anchor');
  assert.deepEqual(appended, [anchor],
    'active review download must attach the staged HTTP download anchor');
  assert.equal(anchor.href, 'http://localhost:8080/__lnm_downloads/test-token/lnm-lesion-edited-native.nii',
    'active review download must point the anchor at the staged HTTP response');
  assert.equal(anchor.download, 'lnm-lesion-edited-native.nii',
    'active review download must keep the edited mask filename');
  assert.equal(anchor.clicked, 1,
    'active review download must click the staged HTTP download anchor');
  assert.equal(downloadDrawingCalls, 0,
    'active review download must not rely on NiiVue filename-based saveImage download');
}

// ---- Test 10d.2a: localhost route without direct save still returns a download URL ----
{
  const app = makeApp();
  const originalFetch = globalThis.fetch;
  let posted = null;
  globalThis.fetch = async (url, options) => {
    posted = { url: String(url), options };
    return {
      ok: true,
      status: 201,
      async json() { return { url: '/__lnm_downloads/test/mask.nii' }; }
    };
  };

  let result;
  try {
    result = await app.createServerDownload(new Uint8Array([1, 2, 3]), 'mask.nii');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(posted.options.method, 'POST',
    'localhost fallback must post bytes to the dev server');
  assert.equal(posted.options.headers['X-LNM-Stage-Only'], '1',
    'localhost fallback must request staged download mode instead of direct-writing to ~/Downloads');
  assert.deepEqual(Array.from(posted.options.body), [1, 2, 3],
    'localhost fallback must post mask bytes unchanged');
  assert.equal(result.url, 'http://localhost:8080/__lnm_downloads/test/mask.nii',
    'localhost fallback must return an absolute download URL when the server does not direct-save');
}

// ---- Test 10d.2b: static-host fallback can stage mask bytes in Cache Storage ----
{
  const app = makeApp();
  const cache = installMockDownloadCache();
  const originalSetTimeout = globalThis.setTimeout;
  const cacheDeleteDelays = [];
  globalThis.setTimeout = (fn, delay) => {
    cacheDeleteDelays.push(delay);
    return 1;
  };

  let downloadUrl = '';
  try {
    downloadUrl = await app.createCachedDownloadUrl(new Uint8Array([1, 2, 3]), 'mask name.nii');
  } finally {
    cache.restore();
    globalThis.setTimeout = originalSetTimeout;
  }

  assert.match(downloadUrl, /^http:\/\/localhost:8080\/__lnm_downloads\/.+\/mask_name\.nii$/,
    'static fallback must use a same-origin service-worker download URL');
  assert.equal(cache.entries.size, 1,
    'static fallback must stage one Cache Storage response');
  const [[storedUrl, response]] = cache.entries;
  assert.equal(storedUrl, downloadUrl,
    'static fallback must return the staged response URL');
  assert.deepEqual(Array.from(new Uint8Array(await response.arrayBuffer())), [1, 2, 3],
    'static fallback must preserve mask bytes exactly');
  assert.equal(response.headers.get('Content-Length'), '3',
    'static fallback must store a non-zero content length');
  assert.deepEqual(cacheDeleteDelays, [600000],
    'static fallback must keep the staged response available long enough for browsers to start saving');
  assert.deepEqual(cache.deletes, [],
    'static fallback must not remove the staged response synchronously');
}

// ---- Test 10d.3: File System Access picker is ignored even when exposed ----
{
  const app = makeApp();
  app.confirmedNativeLesionFile = new File([new Uint8Array([1, 2, 3])], 'confirmed-native-mask.nii');
  const anchor = {
    href: '',
    download: '',
    clicked: 0,
    removed: 0,
    click() { this.clicked += 1; },
    remove() { this.removed += 1; }
  };
  let pickerCalls = 0;
  let fetchCalls = 0;
  const originalShowSaveFilePicker = globalThis.showSaveFilePicker;
  const originalCreateElement = globalThis.document.createElement;
  const originalBody = globalThis.document.body;
  const originalFetch = globalThis.fetch;
  globalThis.showSaveFilePicker = async () => {
    pickerCalls += 1;
    throw new Error('createWritable is blocked in this browser context');
  };
  globalThis.document.createElement = () => anchor;
  globalThis.document.body = { appendChild: () => {} };
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 201,
      async json() {
        return { url: '/__lnm_downloads/token/lnm-lesion-edited-native.nii', byteLength: 3 };
      }
    };
  };

  try {
    await app.downloadEditedLesionMask();
  } finally {
    if (originalShowSaveFilePicker === undefined) delete globalThis.showSaveFilePicker;
    else globalThis.showSaveFilePicker = originalShowSaveFilePicker;
    globalThis.document.createElement = originalCreateElement;
    globalThis.document.body = originalBody;
    globalThis.fetch = originalFetch;
  }

  assert.equal(pickerCalls, 0,
    'mask download must not call showSaveFilePicker because createWritable is blocked in the in-app browser');
  assert.equal(fetchCalls, 1,
    'mask download must stage bytes on the localhost HTTP route');
  assert.equal(anchor.href, 'http://localhost:8080/__lnm_downloads/token/lnm-lesion-edited-native.nii',
    'mask download must use the normal HTTP download URL');
  assert.equal(anchor.clicked, 1,
    'mask download must start the normal HTTP download');
}

// ---- Test 10e: confirming the mask resumes the remaining pipeline stages ----
{
  const app = makeApp();
  const calls = [];
  app._perfRunStart = app._now();
  app._runStage = async (stage) => { calls.push(stage.id); };
  app._pendingMaskResume = {
    pipeline: {
      id: 'resume-test',
      displayName: 'Resume Test',
      stages: [
        { id: 'brain', module: 'brain-extraction' },
        { id: 'seed', module: 'inference-pipeline' },
        { id: 'register', module: 'registration' },
        { id: 'overlap', module: 'parcel-overlap' }
      ]
    },
    nextStageIndex: 2
  };

  await app.resumePipelineAfterMaskConfirmation();

  assert.deepEqual(calls, ['register', 'overlap'],
    'mask confirmation must resume at the stage after editable-seed review');
  assert.equal(app._pendingMaskResume, null,
    'pending resume state must be cleared after resuming');
  assert.ok(app._messages.some(message => /Pipeline complete/.test(message)),
    'resumed pipeline must report completion when remaining stages finish');
}

// ---- Test 11: thresholding schedules a live viewer preview overlay ----
{
  const app = makeApp();
  const summaryEl = { textContent: '' };
  const restoreDocument = useMockElements({
    networkThresholdValue: { value: '10' },
    networkThresholdSymmetric: { checked: true },
    networkThresholdMinCluster: { value: '4' },
    networkThresholdSummary: summaryEl,
    downloadThresholdedNetworkMapButton: { disabled: true }
  });
  const previewCalls = [];
  app.viewerController = {
    loadOverlay: async (file, colormap, opacity, options) => { previewCalls.push([options.stage, file, colormap, opacity]); },
    removeVolumeForStage: () => {}
  };
  app.networkMapData = new Float32Array([-1.0, 0.25, 0.75, 2.0]);
  app.networkMapDims = [2, 2, 1];
  app.networkMapSpacing = [1, 1, 1];
  app.networkMapAffine = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
  ];

  try {
    const mask = app.applyNetworkThreshold();
    assert.equal(mask.reduce((sum, value) => sum + value, 0), 0,
      'top-percent threshold should apply min-cluster cleanup to the binary mask');
    assert.match(summaryEl.textContent, /^0 voxels survive top 10%/,
      'threshold summary should update immediately');
    assert.match(summaryEl.textContent, /cluster≥4 removed 1 voxels/,
      'threshold summary should report how many voxels cluster cleanup removed');

    await waitMs(90);
    await app._thresholdPreviewRenderPromise;

    assert.equal(previewCalls.length, 1,
      'thresholding must schedule exactly one live preview replacement');
    assert.equal(previewCalls[0][0], 'threshold-preview');
    assert.equal(previewCalls[0][1], app.thresholdedMaskFile,
      'preview must render the freshly generated thresholded mask file');
    assert.equal(previewCalls[0][2], 'red');
    assert.equal(previewCalls[0][3], 0.65);
  } finally {
    restoreDocument();
    app.cancelThresholdPreviewOverlay();
  }
}

// ---- Test 12: thresholding labels the final affected map by Yeo network ----
{
  const app = makeApp();
  const summaryEl = { textContent: '' };
  const affectedResultsEl = { classList: makeClassList(['hidden']) };
  const dom = new JSDOM();
  const affectedTableEl = dom.window.document.createElement('table');
  const mapFunctionResultsEl = { classList: makeClassList(['hidden']) };
  const mapFunctionTableEl = dom.window.document.createElement('table');
  const elements = {
    networkThresholdValue: { value: '10' },
    networkThresholdSymmetric: { checked: false },
    networkThresholdMinCluster: { value: '0' },
    networkThresholdSummary: summaryEl,
    affectedNetworkResults: affectedResultsEl,
    affectedNetworkTable: affectedTableEl,
    mapFunctionProfileResults: mapFunctionResultsEl,
    mapFunctionProfileTable: mapFunctionTableEl,
    downloadThresholdedNetworkMapButton: { disabled: true }
  };
  const restoreDocument = useMockElements(elements);
  const originalCreateElement = globalThis.document.createElement;
  globalThis.document.createElement = tag => dom.window.document.createElement(tag);
  app.viewerController = {
    loadOverlay: async () => {},
    removeVolumeForStage: () => {}
  };
  app.networkMapData = new Float32Array([0.1, 2.0, 3.0, 4.0]);
  app.networkMapDims = [2, 2, 1];
  app.networkMapSpacing = [1, 1, 1];
  app.networkMapAffine = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
  ];
  app.selectedAtlasOptionId = 'yeo7';
  app.overlapResult = {
    atlasOption: app.atlasOptions.find(option => option.id === 'yeo7'),
    atlas: {
      data: new Int16Array([1, 2, 7, 2]),
      dims: [2, 2, 1],
      networkLabels: {
        1: 'Visual',
        2: 'Somatomotor',
        7: 'Default'
      }
    }
  };
  app.functionProfiles = {
    sourceLabel: 'Neurosynth v7 via NiMARE',
    networkProfiles: {
      Somatomotor: [{ term: 'motor', score: 0.9 }],
      Default: [{ term: 'memory', score: 0.8 }]
    }
  };

  try {
    const mask = app.applyNetworkThreshold();
    await app._functionalProfileRenderPromise;
    assert.equal(mask.reduce((sum, value) => sum + value, 0), 1,
      'top-percent threshold should keep only the strongest high-valued voxel in this toy map');
    assert.ok(app.affectedNetworkResult,
      'thresholding must store a final affected-network summary');
    assert.deepEqual(
      app.affectedNetworkResult.summary.networks.map(row => [row.network, row.voxelsInLesion]),
      [['Somatomotor', 1]],
      'affected-network summary must aggregate thresholded map voxels by Yeo label'
    );
    assert.equal(affectedResultsEl.classList.contains('hidden'), false,
      'affected-network table must become visible after thresholding');
    assert.ok(affectedTableEl.textContent.includes('Somatomotor'),
      'affected-network table must render the dominant Yeo network name');
    assert.ok(affectedTableEl.textContent.includes('Map %'),
      'affected-network table must use map-specific percent copy');
    assert.equal(mapFunctionResultsEl.classList.contains('hidden'), false,
      'connectivity-map functional profile table must become visible after thresholding');
    assert.ok(mapFunctionTableEl.textContent.includes('motor'),
      'connectivity-map functional profile must rank terms from affected Yeo networks');
    assert.ok(mapFunctionTableEl.textContent.includes('Neurosynth v7 via NiMARE'),
      'connectivity-map functional profile must show its source label');
  } finally {
    globalThis.document.createElement = originalCreateElement;
    restoreDocument();
    app.cancelThresholdPreviewOverlay();
  }
}

// ---- Test 12: min-cluster input recomputes as the user types ----
{
  const app = makeApp();
  const listeners = {};
  const noOpAddEventListener = () => {};
  const minClusterEl = {
    addEventListener: (eventName, handler) => { listeners[eventName] = handler; }
  };
  const restoreDocument = useMockElements({
    networkThresholdMinCluster: minClusterEl,
    networkThresholdValueLabel: { textContent: '' },
    networkThresholdValue: { value: '0.5', addEventListener: noOpAddEventListener },
    networkThresholdSymmetric: { checked: true, addEventListener: noOpAddEventListener }
  });
  let thresholdCalls = 0;
  app.networkMapData = new Float32Array([0, 1]);
  app.applyNetworkThreshold = () => { thresholdCalls += 1; };

  try {
    app.bindEvents();
    assert.equal(typeof listeners.input, 'function',
      'min-cluster input must recompute on input, not only after blur/change');
    listeners.input();
    assert.equal(thresholdCalls, 1,
      'min-cluster input handler should trigger threshold recompute immediately');
  } finally {
    restoreDocument();
  }
}

// ---- Test 12b: min-cluster filters following result tables ----
{
  const app = makeApp();
  const directResultsEl = { classList: makeClassList(['hidden']) };
  const dom = new JSDOM();
  const directTableEl = dom.window.document.createElement('table');
  const directFunctionTable = dom.window.document.createElement('table');
  const affectedResultsEl = { classList: makeClassList(['hidden']) };
  const affectedTableEl = dom.window.document.createElement('table');
  const restoreDocument = useMockElements({
    networkThresholdMinCluster: { value: '30' },
    networkOverlapTable: directTableEl,
    directFunctionProfileResults: directResultsEl,
    directFunctionProfileTable: directFunctionTable,
    affectedNetworkResults: affectedResultsEl,
    affectedNetworkTable: affectedTableEl
  });
  const originalCreateElement = globalThis.document.createElement;
  globalThis.document.createElement = tag => dom.window.document.createElement(tag);
  const atlasOption = app.atlasOptions.find(option => option.id === 'yeo7');
  app.selectedAtlasOptionId = 'yeo7';
  app.overlapResult = {
    atlasOption,
    summary: {
      totalLesionVoxels: 40,
      networks: [
        { network: 'Somatomotor', voxelsInLesion: 31, fractionOfLesion: 31 / 40, parcels: [2] },
        { network: 'Default', voxelsInLesion: 9, fractionOfLesion: 9 / 40, parcels: [7] }
      ]
    },
    networkSizes: {}
  };
  app.affectedNetworkResult = {
    atlasOption,
    summary: {
      totalLesionVoxels: 35,
      networks: [
        { network: 'Visual', voxelsInLesion: 32, fractionOfLesion: 32 / 35, parcels: [1] },
        { network: 'Default', voxelsInLesion: 3, fractionOfLesion: 3 / 35, parcels: [7] }
      ]
    }
  };
  app.functionProfiles = {
    sourceLabel: 'Neurosynth v7 via NiMARE',
    networkProfiles: {
      Somatomotor: [{ term: 'motor', score: 0.9 }],
      Default: [{ term: 'memory', score: 0.9 }]
    }
  };

  try {
    app.renderDirectOverlapTable();
    assert.ok(directTableEl.textContent.includes('Somatomotor'),
      'direct overlap table must keep rows meeting the min-cluster filter');
    assert.equal((directTableEl.textContent + affectedTableEl.textContent).includes('Default'), false,
      'direct overlap table must hide rows below the min-cluster filter');

    await app.updateDirectFunctionProfile();
    assert.ok(directFunctionTable.textContent.includes('motor'),
      'direct functional profile must use the filtered direct-overlap summary');
    assert.equal(directFunctionTable.textContent.includes('memory'), false,
      'direct functional profile must not include terms from hidden rows');

    app.renderAffectedNetworkTable();
    assert.ok(affectedTableEl.textContent.includes('Visual'),
      'affected-network table must keep rows meeting the min-cluster filter');
    assert.equal((directTableEl.textContent + affectedTableEl.textContent).includes('Default'), false,
      'affected-network table must hide rows below the min-cluster filter');
  } finally {
    globalThis.document.createElement = originalCreateElement;
    restoreDocument();
  }
}

// ---- Test 13: percentile UI uses top-percent semantics ----
{
  const app = makeApp();
  const valueEl = { value: '0' };
  const elements = {
    networkThresholdValue: valueEl,
    networkThresholdSymmetric: { checked: true },
    networkThresholdMinCluster: { value: '0' },
    networkThresholdSummary: { textContent: '' },
    downloadThresholdedNetworkMapButton: { disabled: true }
  };
  const restoreDocument = useMockElements(elements);
  app.viewerController = {
    loadOverlay: async () => {},
    removeVolumeForStage: () => {}
  };
  app.networkMapData = new Float32Array([1, 2, 3, 4]);
  app.networkMapDims = [2, 2, 1];
  app.networkMapSpacing = [1, 1, 1];
  app.networkMapAffine = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
  ];

  try {
    app.configureTopPercentThresholdSlider({ resetValue: true });
    assert.equal(valueEl.min, '0', 'top-percent slider min must be 0');
    assert.equal(valueEl.max, '10', 'top-percent slider max must be 10 for easier adjustment');
    assert.equal(valueEl.step, '0.1', 'top-percent slider step must allow fine 0.1% adjustment');
    assert.equal(valueEl.value, '5', 'top-percent slider reset should land on the 5% default');

    valueEl.value = '0';
    const mask0 = app.applyNetworkThreshold();
    assert.equal(mask0.reduce((sum, value) => sum + value, 0), 0,
      'top 0% must keep no voxels, not the whole map');
    assert.match(elements.networkThresholdSummary.textContent, /top 0%/,
      'summary must report user-facing top-percent semantics');

    valueEl.value = '10';
    const mask10 = app.applyNetworkThreshold();
    assert.equal(mask10.reduce((sum, value) => sum + value, 0), 1,
      'top 10% of four ranked voxels should keep only the strongest voxel');
    assert.match(elements.networkThresholdSummary.textContent, /top 10%/,
      'summary must track the top-percent slider value');
  } finally {
    restoreDocument();
    app.cancelThresholdPreviewOverlay();
  }
}

// ---- Test 14: version label de-duplicates the staging short SHA ----
{
  assert.equal(
    formatVersionLabel('0.17.1-staging+31ff9d1', {
      sha: '31ff9d1',
      branch: 'main',
      dirty: false
    }),
    'v0.17.1-staging+31ff9d1',
    'staging version must not append the same git SHA twice'
  );
  assert.equal(
    formatVersionLabel('0.17.1', {
      sha: '31ff9d1',
      branch: 'main',
      dirty: false
    }),
    'v0.17.1 (31ff9d1)',
    'plain versions should still surface build-info SHA'
  );
}

// ---- Test 14b: the pinned knowledge base is described from the manifest alone ----
{
  const kbAsset = {
    id: 'kb-approved', supportStatus: 'supported', kbCommit: 'cc92791',
    kbExportedOn: '2026-11-02', kbContentDigest: '4959b3b0c6e2146b',
    kbSourceCommit: '5ad3d7425318e24ba225422456782d0db154830c', kbRepository: 'https://github.com/micmas/stroke-aphasia-kb',
  };
  const manifestWith = (...annotationAssets) => ({
    kbReport: { annotationAssetId: 'kb-approved', draftsAnnotationAssetId: 'kb-drafts' },
    annotationAssets,
  });
  const drafts = { ...kbAsset, id: 'kb-drafts', kbCommit: 'ffffff0' };
  const kbManifest = manifestWith(drafts, kbAsset);
  assert.deepEqual(formatKbVersion(kbManifest), {
    digest: '4959b3b0c6e2146b',
    line: '5ad3d74 · digest 4959b3b0c6e2146b · exported 2026-11-02',
    exportVersion: 'cc92791, exported 2026-11-02',
    sourceCommit: '5ad3d74',
    sourceUrl: 'https://github.com/micmas/stroke-aphasia-kb/commit/5ad3d7425318e24ba225422456782d0db154830c',
  });
  assert.equal(formatKbVersion(kbManifest, 'drafts').exportVersion, 'ffffff0, exported 2026-11-02');
  assert.equal(formatKbVersion(manifestWith(kbAsset, { ...drafts, supportStatus: 'pending' }), 'drafts'), null);
  assert.equal(formatKbVersion(manifestWith({ ...kbAsset, kbCommit: null })).exportVersion,
    'digest 4959b3b0, exported 2026-11-02');
  assert.equal(formatKbVersion(manifestWith({ ...kbAsset, kbSourceCommit: 'main' })).sourceUrl, '');
  assert.equal(formatKbVersion(manifestWith({ ...kbAsset, kbRepository: 'javascript:alert(1)' })).sourceUrl, '');
  assert.equal(formatKbVersion(manifestWith()), null);
  assert.equal(formatKbVersion(null), null);
}

// ---- Test 15: atlas label coverage note is neutral, not a brain-mask warning ----
{
  const app = makeApp();
  const classOps = [];
  const coverageEl = {
    textContent: '',
    classList: {
      add: (cls) => { classOps.push(['add', cls]); },
      remove: (cls) => { classOps.push(['remove', cls]); }
    }
  };
  const restoreDocument = useMockElements({ outsideAtlasWarning: coverageEl });

  try {
    app.showAtlasCoverageNote(2, 7);
    assert.equal(
      coverageEl.textContent,
      '5 of 7 lesion voxels are assigned to Schaefer 400 parcels labels; 2 are unlabeled by this atlas.',
      'coverage note must report assigned and unlabeled atlas-label voxels'
    );
    assert.deepEqual(classOps.at(-1), ['remove', 'hidden'],
      'coverage note should be visible when any lesion voxels are unlabeled');

    app.showAtlasCoverageNote(0, 7);
    assert.equal(coverageEl.textContent, '',
      'coverage note should clear when all lesion voxels are labelled');
    assert.deepEqual(classOps.at(-1), ['add', 'hidden'],
      'coverage note should hide when there are no unlabeled voxels');
  } finally {
    restoreDocument();
  }
}

// ---- Test 16: unavailable viewer layers are disabled and unchecked ----
{
  const app = makeApp();
  app.structuralFile = { name: 't1.nii' };
  app.viewerController = {
    getVolumeIndexForStage: stage => stage === 'structural' ? 0 : null
  };

  const makeToggle = () => ({
    checked: true,
    disabled: false,
    addEventListener: () => {}
  });
  const toggles = {
    layerToggleT1: makeToggle(),
    layerToggleBrainMask: makeToggle(),
    layerToggleLesionMask: makeToggle(),
    layerToggleThresholdMap: makeToggle(),
    layerToggleAtlasQc: makeToggle()
  };
  const restoreDocument = useMockElements(toggles);

  try {
    app.refreshViewerLayerControls();
    assert.equal(toggles.layerToggleT1.disabled, false,
      'available structural layer must remain enabled');
    assert.equal(toggles.layerToggleT1.checked, true,
      'available structural layer must mirror the visible preference');
    assert.equal(toggles.layerToggleAtlasQc.disabled, true,
      'Yeo atlas toggle must be disabled before an atlas-QC volume is available');
    assert.equal(toggles.layerToggleAtlasQc.checked, false,
      'unavailable Yeo atlas toggle must not appear checked');
  } finally {
    restoreDocument();
  }
}

// ---- Test 16: direct lesion overlap renders exploratory functional terms ----
{
  const app = makeApp();
  const directResultsEl = { classList: makeClassList(['hidden']) };
  const directTableEl = { innerHTML: '', appendChild: () => {} };
  const restoreDocument = useMockElements({
    directFunctionProfileResults: directResultsEl,
    directFunctionProfileTable: directTableEl
  });
  const originalCreateElement = globalThis.document.createElement;
  const renderedText = [];
  globalThis.document.createElement = (tagName) => {
    let text = '';
    return {
      tagName,
      children: [],
      style: {},
      classList: makeClassList(),
      appendChild(child) { this.children.push(child); },
      setAttribute: () => {},
      set textContent(value) {
        text = value;
        renderedText.push(value);
      },
      get textContent() { return text; }
    };
  };
  app.selectedAtlasOptionId = 'yeo7';
  app.overlapResult = {
    atlasOption: app.atlasOptions.find(option => option.id === 'yeo7'),
    summary: {
      networks: [
        { network: 'Visual', fractionOfLesion: 0.6 },
        { network: 'Default', fractionOfLesion: 0.4 }
      ]
    }
  };
  app.functionProfiles = {
    sourceLabel: 'Neurosynth v7 via NiMARE',
    networkProfiles: {
      Visual: [{ term: 'visual', score: 0.8 }],
      Default: [{ term: 'memory', score: 0.7 }]
    }
  };

  try {
    const ranked = await app.updateDirectFunctionProfile();
    assert.equal(directResultsEl.classList.contains('hidden'), false,
      'direct functional profile table must become visible after overlap');
    assert.equal(ranked[0].term, 'visual',
      'direct functional profile must weight terms by direct lesion-overlap fractions');
    assert.ok(renderedText.includes('Neurosynth v7 via NiMARE'),
      'direct functional profile must show its source label');
  } finally {
    globalThis.document.createElement = originalCreateElement;
    restoreDocument();
  }
}

// ---- Test 16: viewer layer toggles bind to stage visibility ----
{
  const app = makeApp();
  app.structuralFile = { name: 't1.nii' };
  app.brainmaskFile = { name: 'brainmask.nii' };
  app.lesionMaskFile = { name: 'lesion.nii' };
  app.thresholdedMaskFile = { name: 'threshold.nii' };
  app.patientAtlasFile = { name: 'atlas-patient.nii' };
  app.maskReviewActive = true;

  const listeners = {};
  const makeToggle = id => ({
    checked: true,
    disabled: true,
    addEventListener: (eventName, handler) => { listeners[`${id}:${eventName}`] = handler; }
  });
  const toggles = {
    layerToggleT1: makeToggle('layerToggleT1'),
    layerToggleBrainMask: makeToggle('layerToggleBrainMask'),
    layerToggleLesionMask: makeToggle('layerToggleLesionMask'),
    layerToggleThresholdMap: makeToggle('layerToggleThresholdMap'),
    layerToggleAtlasQc: makeToggle('layerToggleAtlasQc')
  };
  const restoreDocument = useMockElements(toggles);
  const stageVisibilityCalls = [];
  const drawingVisibilityCalls = [];
  const activeStages = new Set(['structural', 'brainmask', 'segmentation', 'lesion', 'threshold-preview', 'atlas-qc']);
  app.viewerController = {
    getVolumeIndexForStage: stage => activeStages.has(stage) ? 1 : null,
    setStageVisible: (stage, visible) => {
      stageVisibilityCalls.push([stage, visible]);
      return true;
    }
  };
  app.maskDrawingController = {
    hasDrawing: true,
    setVisible: (visible) => { drawingVisibilityCalls.push(visible); }
  };

  try {
    app.bindEvents();
    for (const el of Object.values(toggles)) {
      assert.equal(el.disabled, false, 'available layer toggles must be enabled');
      assert.equal(el.checked, true, 'available layer toggles default visible');
    }

    listeners['layerToggleBrainMask:change']({ target: { checked: false } });
    assert.equal(app.viewerLayerVisibility.brainmask, false,
      'brain-mask toggle must persist app-level visibility state');
    assert.deepEqual(stageVisibilityCalls.at(-1), ['brainmask', false],
      'brain-mask toggle must target the brainmask viewer stage');

    listeners['layerToggleLesionMask:change']({ target: { checked: false } });
    assert.ok(stageVisibilityCalls.some(call => call[0] === 'segmentation' && call[1] === false),
      'lesion toggle must hide the native segmentation stage');
    assert.ok(stageVisibilityCalls.some(call => call[0] === 'lesion' && call[1] === false),
      'lesion toggle must hide the Yeo/manual lesion stage');
    assert.equal(drawingVisibilityCalls.at(-1), false,
      'lesion toggle must hide the active editable drawing overlay');

    listeners['layerToggleLesionMask:change']({ target: { checked: true } });
    await waitForMicrotaskCondition(() => drawingVisibilityCalls.at(-1) === true,
      'lesion toggle must restore the active editable drawing overlay');
    assert.equal(drawingVisibilityCalls.at(-1), true,
      'lesion toggle must restore the active editable drawing overlay');

    listeners['layerToggleAtlasQc:change']({ target: { checked: false } });
    assert.deepEqual(stageVisibilityCalls.at(-1), ['atlas-qc', false],
      'atlas QC toggle must target the subject-space atlas viewer stage');
  } finally {
    restoreDocument();
  }
}

// ---- Test 16a: layer controls reflect the active viewer stack, not stale files ----
{
  const app = makeApp();
  app.structuralFile = { name: 't1.nii' };
  app.brainmaskFile = { name: 'brainmask.nii' };
  app.lesionMaskFile = { name: 'lesion-mask.nii' };
  app.lesionFile = { name: 'lesion.nii' };
  app.patientAtlasFile = { name: 'atlas-patient.nii' };
  app.patientThresholdedMaskFile = { name: 'threshold-patient.nii' };
  const activeStages = new Set(['structural', 'threshold-preview']);
  app.viewerController = {
    getVolumeIndexForStage: stage => activeStages.has(stage) ? 1 : null
  };
  const makeToggle = () => ({ checked: true, disabled: false });
  const toggles = {
    layerToggleT1: makeToggle(),
    layerToggleBrainMask: makeToggle(),
    layerToggleLesionMask: makeToggle(),
    layerToggleThresholdMap: makeToggle(),
    layerToggleAtlasQc: makeToggle()
  };
  const restoreDocument = useMockElements(toggles);

  try {
    app.refreshViewerLayerControls();
    assert.deepEqual(
      Object.fromEntries(Object.entries(toggles).map(([id, el]) => [id, { checked: el.checked, disabled: el.disabled }])),
      {
        layerToggleT1: { checked: true, disabled: false },
        layerToggleBrainMask: { checked: false, disabled: false },
        layerToggleLesionMask: { checked: false, disabled: false },
        layerToggleThresholdMap: { checked: true, disabled: false },
        layerToggleAtlasQc: { checked: false, disabled: false }
      },
      'final threshold view controls must be unchecked for inactive layers but enabled when data exists'
    );
  } finally {
    restoreDocument();
  }
}

// ---- Test 16b: checking an available inactive layer adds it to the viewer stack ----
{
  const app = makeApp();
  app.structuralFile = { name: 't1.nii' };
  app.brainmaskFile = { name: 'brainmask.nii' };
  app.lesionMaskFile = { name: 'lesion-mask.nii' };
  app.patientAtlasFile = { name: 'atlas-patient.nii' };
  app.patientThresholdedMaskFile = { name: 'threshold-patient.nii' };
  const activeStages = new Set(['structural', 'threshold-preview']);
  const listeners = {};
  const overlayCalls = [];
  const visibilityCalls = [];
  const makeToggle = id => ({
    checked: true,
    disabled: false,
    addEventListener: (eventName, handler) => { listeners[`${id}:${eventName}`] = handler; }
  });
  const toggles = {
    layerToggleT1: makeToggle('layerToggleT1'),
    layerToggleBrainMask: makeToggle('layerToggleBrainMask'),
    layerToggleLesionMask: makeToggle('layerToggleLesionMask'),
    layerToggleThresholdMap: makeToggle('layerToggleThresholdMap'),
    layerToggleAtlasQc: makeToggle('layerToggleAtlasQc')
  };
  const restoreDocument = useMockElements(toggles);
  app.viewerController = {
    getVolumeIndexForStage: stage => activeStages.has(stage) ? 1 : null,
    removeVolumeForStage: () => false,
    loadOverlay: async (file, colormap, opacity, options = {}) => {
      overlayCalls.push([file, colormap, opacity, options]);
      if (options.stage) activeStages.add(options.stage);
    },
    setStageVisible: (stage, visible) => {
      visibilityCalls.push([stage, visible]);
      return activeStages.has(stage);
    }
  };

  try {
    app.bindViewerLayerToggles();
    assert.equal(toggles.layerToggleBrainMask.checked, false,
      'inactive-but-available brain mask starts unchecked');
    assert.equal(toggles.layerToggleBrainMask.disabled, false,
      'inactive-but-available brain mask can be activated');

    listeners['layerToggleBrainMask:change']({ target: { checked: true } });
    await waitForMicrotaskCondition(() => activeStages.has('brainmask') && toggles.layerToggleBrainMask.checked,
      'checking brain mask must load the brainmask overlay and refresh the checkbox');
    assert.equal(overlayCalls.at(-1)[0], app.brainmaskFile,
      'brain-mask activation must load the stored brain mask file');
    assert.equal(overlayCalls.at(-1)[3].stage, 'brainmask');
    assert.equal(toggles.layerToggleBrainMask.checked, true,
      'brain-mask checkbox must become checked after the overlay is loaded');

    listeners['layerToggleLesionMask:change']({ target: { checked: true } });
    await waitForMicrotaskCondition(() => activeStages.has('segmentation') && toggles.layerToggleLesionMask.checked,
      'checking lesion mask must load the lesion overlay and refresh the checkbox');
    assert.equal(overlayCalls.at(-1)[0], app.lesionMaskFile,
      'lesion activation must prefer the confirmed MNI160 lesion mask');
    assert.equal(overlayCalls.at(-1)[3].stage, 'segmentation');

    listeners['layerToggleAtlasQc:change']({ target: { checked: true } });
    await waitForMicrotaskCondition(() => activeStages.has('atlas-qc') && toggles.layerToggleAtlasQc.checked,
      'checking Yeo atlas must load the atlas-QC overlay and refresh the checkbox');
    assert.equal(overlayCalls.at(-1)[0], app.patientAtlasFile,
      'Yeo atlas activation must load the projected patient-space atlas');
    assert.equal(overlayCalls.at(-1)[3].stage, 'atlas-qc');
  } finally {
    restoreDocument();
  }
}

// ---- Test 16c: mask-review brain-mask toggle uses the native-space mask ----
{
  const app = makeApp();
  const affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  app.structuralFile = tagSpatialFile({ name: 'lnm-prealign-t1.nii' }, {
    space: VOLUME_SPACES.MNI160,
    dims: [160, 160, 192],
    affine
  });
  app.nativeStructuralFile = tagSpatialFile({ name: 'native-t1.nii' }, {
    space: VOLUME_SPACES.NATIVE_T1,
    dims: [128, 128, 128],
    affine
  });
  app.viewerBaseFile = app.nativeStructuralFile;
  app.brainmaskFile = tagSpatialFile({ name: 'lnm-prealign-brainmask.nii' }, {
    space: VOLUME_SPACES.MNI160,
    dims: [160, 160, 192],
    affine
  });
  app.nativeBrainmaskFile = tagSpatialFile({ name: 'native-brainmask.nii' }, {
    space: VOLUME_SPACES.NATIVE_T1,
    dims: [128, 128, 128],
    affine
  });
  app.maskReviewActive = true;
  const activeStages = new Set(['structural']);
  const listeners = {};
  const overlayCalls = [];
  const makeToggle = id => ({
    checked: true,
    disabled: false,
    addEventListener: (eventName, handler) => { listeners[`${id}:${eventName}`] = handler; }
  });
  const toggles = {
    layerToggleT1: makeToggle('layerToggleT1'),
    layerToggleBrainMask: makeToggle('layerToggleBrainMask'),
    layerToggleLesionMask: makeToggle('layerToggleLesionMask'),
    layerToggleThresholdMap: makeToggle('layerToggleThresholdMap'),
    layerToggleAtlasQc: makeToggle('layerToggleAtlasQc')
  };
  const restoreDocument = useMockElements(toggles);
  app.viewerController = {
    getVolumeIndexForStage: stage => {
      if (stage === 'structural') return 0;
      return activeStages.has(stage) ? 1 : null;
    },
    removeVolumeForStage: () => false,
    loadOverlay: async (file, colormap, opacity, options = {}) => {
      overlayCalls.push([file, colormap, opacity, options]);
      if (options.stage) activeStages.add(options.stage);
    },
    setStageVisible: () => true
  };

  try {
    app.bindViewerLayerToggles();
    assert.equal(toggles.layerToggleBrainMask.disabled, false,
      'native-space brain mask must be available during lesion-mask review');
    assert.equal(toggles.layerToggleBrainMask.checked, false,
      'inactive review brain mask starts unchecked until the user activates it');

    listeners['layerToggleBrainMask:change']({ target: { checked: true } });
    await waitForMicrotaskCondition(() => activeStages.has('brainmask') && toggles.layerToggleBrainMask.checked,
      'checking brain mask in review mode must load a brainmask overlay');
    assert.equal(overlayCalls.at(-1)[0], app.nativeBrainmaskFile,
      'review-mode brain-mask activation must load the native-space mask, not the prealigned mask');
    assert.equal(overlayCalls.at(-1)[3].stage, 'brainmask');
  } finally {
    restoreDocument();
  }

  app.viewerController = null;
  app.nativeBrainmaskFile = null;
  assert.equal(app.getViewerLayerAvailable('brainmask'), false,
    'review-mode brain-mask layer must be unavailable rather than showing a wrong-space prealigned mask');
}

// ---- Test 16d: viewer overlays reject tagged space mismatches before render ----
{
  const app = makeApp();
  const affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  app.structuralFile = tagSpatialFile({ name: 'native-t1.nii' }, {
    space: VOLUME_SPACES.NATIVE_T1,
    dims: [2, 2, 2],
    affine
  });
  app.viewerBaseFile = app.structuralFile;
  app.lesionMaskFile = tagSpatialFile({ name: 'mni-lesion.nii' }, {
    space: VOLUME_SPACES.MNI160,
    dims: [2, 2, 2],
    affine
  });
  let overlayCalls = 0;
  app.viewerController = {
    getVolumeIndexForStage: stage => stage === 'structural' ? 0 : null,
    removeVolumeForStage: () => false,
    loadOverlay: async () => { overlayCalls += 1; }
  };
  await assert.rejects(
    () => app.ensureViewerLayerLoaded('lesion'),
    /Lesion mask overlay: base is in native-t1, overlay is in mni160/,
    'lesion-mask toggle must reject a wrong-space mask before loading the overlay'
  );
  assert.equal(overlayCalls, 0,
    'wrong-space overlays must not be passed to NiiVue');
}

// ---- Test 17: threshold preview chooses patient-space projection when available ----
{
  const app = makeApp();
  app.structuralFile = { name: 't1.nii' };
  app.thresholdedMaskFile = { name: 'threshold.nii' };
  app.networkMapAffine = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  app.hasRegistrationDisplacement = true;
  app.viewerController = {};
  const projected = [];
  let patientStackRenders = 0;
  let atlasRenders = 0;
  app.projectThresholdToPatientSpace = async (version) => {
    projected.push(version);
    app.patientThresholdedMaskFile = { name: 'patient-threshold.nii' };
  };
  app.renderPatientLayerStack = async () => { patientStackRenders += 1; };
  app.renderAtlasThresholdPreviewOverlay = async () => { atlasRenders += 1; };

  await app.renderThresholdPreviewOverlay(app._thresholdPreviewVersion);

  assert.equal(projected.length, 1,
    'registered structural runs must project threshold masks to patient space');
  assert.equal(patientStackRenders, 1,
    'patient-space projection must render the patient layer stack');
  assert.equal(atlasRenders, 0,
    'patient-space projection must not fall back to the atlas preview');
}

// ---- Test 17a: final patient-space threshold view only shows T1 + threshold ----
{
  const app = makeApp();
  app.structuralFile = { name: 't1.nii' };
  app.brainmaskFile = { name: 'brainmask.nii' };
  app.lesionMaskFile = { name: 'lesion-mask.nii' };
  app.lesionFile = { name: 'lesion.nii' };
  app.patientAtlasFile = { name: 'atlas-patient.nii' };
  app.patientThresholdedMaskFile = { name: 'threshold-patient.nii' };
  const renderedStacks = [];
  app.viewerController = {
    loadVolumeStack: async (entries) => { renderedStacks.push(entries); },
    setStageVisible: () => true
  };

  await app.renderPatientLayerStack();

  const stages = renderedStacks.at(-1).map(entry => entry.stage);
  assert.deepEqual(stages, ['structural', 'threshold-preview'],
    'final patient-space threshold view must load only the structural T1 and threshold map');
}

// ---- Test 17b: advanced atlas-alignment QC button mirrors subject-atlas
//      enablement and invokes the existing visual QC overlay path ----
{
  const app = makeApp();
  const listeners = {};
  const makeButton = id => ({
    disabled: false,
    addEventListener: (eventName, handler) => { listeners[`${id}:${eventName}`] = handler; }
  });
  const controls = {
    checkAtlasAlignmentButton: makeButton('checkAtlasAlignmentButton'),
    registrationQcMode: {
      value: 'mni',
      addEventListener: (eventName, handler) => { listeners[`registrationQcMode:${eventName}`] = handler; }
    },
    showSubjectAtlasButton: makeButton('showSubjectAtlasButton'),
    downloadSubjectAtlasButton: makeButton('downloadSubjectAtlasButton')
  };
  const restoreDocument = useMockElements(controls);
  let qcCalls = 0;
  app.showRegistrationQc = async () => { qcCalls += 1; };

  try {
    app.bindEvents();
    assert.equal(controls.checkAtlasAlignmentButton.disabled, true,
      'advanced atlas QC button starts disabled before registration');
    assert.equal(controls.showSubjectAtlasButton.disabled, true,
      'results atlas QC button starts disabled before registration');

    app.structuralFile = { name: 't1.nii' };
    app.hasRegistrationDisplacement = false;
    app.refreshSubjectAtlasControls();
    assert.equal(controls.checkAtlasAlignmentButton.disabled, true,
      'advanced atlas QC button stays disabled until registration displacement exists');
    assert.equal(controls.showSubjectAtlasButton.disabled, true,
      'results atlas QC button stays disabled until registration displacement exists');

    app.hasRegistrationDisplacement = true;
    app.refreshSubjectAtlasControls();
    assert.equal(controls.checkAtlasAlignmentButton.disabled, false,
      'advanced atlas QC button enables after structural T1 + registration');
    assert.equal(controls.showSubjectAtlasButton.disabled, false,
      'results atlas QC button enables after structural T1 + registration');

    listeners['checkAtlasAlignmentButton:click']();
    await waitForMicrotaskCondition(() => qcCalls === 1,
      'advanced atlas QC button must invoke showRegistrationQc');
  } finally {
    restoreDocument();
  }
}

// ---- Test 17c: Patient/MNI registration blend slider drives the
//      registered-patient overlay opacity in QC views ----
{
  const app = makeApp();
  const listeners = {};
  const controls = {
    registrationBlendValue: {
      value: '0.75',
      addEventListener: (eventName, handler) => { listeners[`registrationBlendValue:${eventName}`] = handler; }
    },
    registrationBlendLabel: { textContent: '' }
  };
  const restoreDocument = useMockElements(controls);
  const stageOpacityCalls = [];
  const appliedStages = [];
  let glUpdates = 0;

  app.viewerController = {
    setStageOpacity: (stage, opacity, options = {}) => {
      stageOpacityCalls.push([stage, opacity, options]);
      if (options.apply) appliedStages.push(stage);
      if (options.redraw) glUpdates += 1;
      return true;
    },
    nv: {
      updateGLVolume: () => { glUpdates += 1; },
      drawScene: () => {}
    }
  };

  try {
    app.bindEvents();
    assert.equal(app.registrationBlendValue, 0.75,
      'registration blend slider value must initialize app state');
    assert.equal(controls.registrationBlendLabel.textContent, '75% patient',
      'registration blend label must describe the registered-patient opacity');

    controls.registrationBlendValue.value = '0';
    listeners['registrationBlendValue:input']();
    assert.deepEqual(stageOpacityCalls.at(-1).slice(0, 2), ['registered-t1-mni160', 0],
      'MNI-only blend must set registered-patient overlay opacity to zero');
    assert.equal(controls.registrationBlendLabel.textContent, 'MNI template',
      'zero blend label must identify the fixed MNI template');

    controls.registrationBlendValue.value = '1';
    listeners['registrationBlendValue:change']();
    assert.deepEqual(stageOpacityCalls.at(-1).slice(0, 2), ['registered-t1-mni160', 1],
      'patient-only blend must set registered-patient overlay opacity to one');
    assert.equal(controls.registrationBlendLabel.textContent, 'Registered patient',
      'full blend label must identify the registered patient scan');
    assert.ok(appliedStages.includes('registered-t1-mni160'),
      'blend changes must be applied to the active registered-patient stage');
    assert.ok(glUpdates >= 2,
      'viewer must redraw after active registration blend changes');
  } finally {
    restoreDocument();
  }
}

// ---- Test 17d: moving the Patient/MNI blend slider opens MNI QC if
//      registration artifacts exist but the active viewer is still patient-space ----
{
  const app = makeApp();
  const listeners = {};
  const controls = {
    registrationQcMode: {
      value: 'patient',
      addEventListener: (eventName, handler) => { listeners[`registrationQcMode:${eventName}`] = handler; }
    },
    registrationBlendValue: {
      value: '0.6',
      addEventListener: (eventName, handler) => { listeners[`registrationBlendValue:${eventName}`] = handler; }
    },
    registrationBlendLabel: { textContent: '' }
  };
  const restoreDocument = useMockElements(controls);
  let mniRenders = 0;
  app.hasRegistrationDisplacement = true;
  app.registeredT1MniFile = { name: 'registered.nii' };
  app.viewerController = {
    setStageOpacity: () => false
  };
  app.renderMniRegistrationQc = async () => { mniRenders += 1; };

  try {
    app.bindEvents();
    listeners['registrationBlendValue:input']();
    await waitForMicrotaskCondition(() => mniRenders === 1,
      'blend slider must render MNI QC when the blend target is not active');
    assert.equal(controls.registrationQcMode.value, 'mni',
      'blend slider must switch the QC selector to MNI space before rendering');
    assert.equal(app.registrationQcMode, 'mni',
      'blend slider must update app QC mode to MNI space');
  } finally {
    restoreDocument();
  }
}

// ---- Test 17e: registration QC render modes use MNI-space artifacts ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const affine = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
  ];
  const templateBuffer = writeNifti1(new Float32Array([0, 1]), {
    dims: [2, 1, 1],
    spacing: [1, 1, 1],
    affine,
    description: 'qc template'
  });
  const registeredBuffer = writeNifti1(new Float32Array([1, 0]), {
    dims: [2, 1, 1],
    spacing: [1, 1, 1],
    affine,
    description: 'qc registered'
  });
  const displacementBuffer = writeNifti1(new Float32Array([0, 3]), {
    dims: [2, 1, 1],
    spacing: [1, 1, 1],
    affine,
    description: 'qc displacement'
  });
  const atlasBuffer = writeNifti1(new Uint8Array([1, 2]), {
    dims: [2, 1, 1],
    spacing: [1, 1, 1],
    affine,
    description: 'qc yeo atlas'
  });

  app.registrationTemplateFile = makeNiftiFile('template.nii', templateBuffer);
  app.yeoAtlasMni160File = makeNiftiFile('yeo-mni.nii', atlasBuffer);
  app.handleStageData({ stage: 'registered-t1-mni160', niftiData: registeredBuffer });
  app.handleStageData({ stage: 'registration-displacement-mag', niftiData: displacementBuffer });
  assert.equal(app.registeredT1MniFile.name, 'lnm-registered-t1-mni160.nii',
    'registered T1 QC stage must be cached as a File');
  assert.equal(app.displacementMagnitudeFile.name, 'lnm-registration-displacement-mag.nii',
    'displacement magnitude QC stage must be cached as a File');
  app.registrationBlendValue = 0.8;

  const renderedStacks = [];
  app.viewerController = {
    loadVolumeStack: async (entries) => { renderedStacks.push(entries); },
    setStageVisible: () => true,
    setStageOpacity: () => false
  };

  await app.renderMniRegistrationQc();
  assert.deepEqual(renderedStacks.at(-1).map(entry => entry.stage), [
    'registration-template',
    'registered-t1-mni160'
  ], 'MNI QC view must show only the fixed template and registered T1');
  assert.equal(renderedStacks.at(-1).find(entry => entry.stage === 'registered-t1-mni160').opacity, 0.8,
    'MNI QC view must use the Patient/MNI blend slider for registered T1 opacity');

  await app.renderCheckerboardRegistrationQc();
  assert.deepEqual(renderedStacks.at(-1).map(entry => entry.stage), [
    'registration-checkerboard'
  ], 'checkerboard QC view must show only the fixed-template/registered-T1 checkerboard');
  assert.ok(app.registrationCheckerboardFile,
    'checkerboard QC view must cache the generated checkerboard NIfTI');

  await app.renderDisplacementRegistrationQc();
  assert.ok(renderedStacks.at(-1).some(entry => entry.stage === 'registration-displacement' && entry.scalar),
    'displacement QC view must render the displacement magnitude map as a scalar overlay');
  assert.equal(renderedStacks.at(-1).find(entry => entry.stage === 'registered-t1-mni160').opacity, 0.8,
    'displacement QC view must retain the same registered T1 blend for patient/template comparison');
}

// ---- Test 18: patient projection resamples Yeo threshold onto lnm-mni160,
//      not the structural/prealign affine ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const thresholdData = new Uint8Array(5 * 5 * 5);
  thresholdData[0] = 1;
  const thresholdAffine = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
  ];
  const mni160Data = new Uint8Array(2 * 2 * 2);
  const mni160Affine = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
  ];
  const structuralData = new Uint8Array(2 * 2 * 2);
  const structuralAffine = [
    1, 0, 0, 2,
    0, 1, 0, 0,
    0, 0, 1, 0
  ];
  app.thresholdedMaskFile = makeNiftiFile('threshold.nii', writeNifti1(thresholdData, {
    dims: [5, 5, 5],
    spacing: [1, 1, 1],
    affine: thresholdAffine,
    description: 'synthetic threshold'
  }));
  app.structuralFile = makeNiftiFile('structural-prealign.nii', writeNifti1(structuralData, {
    dims: [2, 2, 2],
    spacing: [1, 1, 1],
    affine: structuralAffine,
    description: 'synthetic structural with shifted affine'
  }));
  const mni160Buffer = writeNifti1(mni160Data, {
    dims: [2, 2, 2],
    spacing: [1, 1, 1],
    affine: mni160Affine,
    description: 'synthetic lnm-mni160'
  });

  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.caches = undefined;
  const fetched = [];
  globalThis.fetch = async (url) => {
    const href = String(url);
    fetched.push(href);
    if (href.includes('manifest.json')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            atlasAssets: [{
              id: 'lnm-mni160',
              sourceUrl: 'https://example.test/lnm-mni160.nii',
              cacheKey: 'lnm-mni160-test',
              dims: [2, 2, 2],
              supportStatus: 'supported'
            }]
          };
        }
      };
    }
    if (href === 'https://example.test/lnm-mni160.nii') {
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return mni160Buffer; }
      };
    }
    throw new Error(`unexpected fetch in test: ${href}`);
  };

  try {
    const { mask, dims } = await app.resampleThresholdMaskToStructuralGrid();
    assert.deepEqual(dims, [2, 2, 2],
      'projection input to inverse-warp must use lnm-mni160 dims');
    assert.equal(mask[0], 1,
      'Yeo threshold must be sampled through the lnm-mni160 affine');
    assert.equal(mask[1], 0,
      'synthetic threshold should not be shifted through the structural affine');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  }
}

// ---- Test 19: prealign writes fixed lnm-mni160 headers, not the sampling affine ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  app.viewerController = {
    loadBaseVolume: async () => {},
    loadOverlay: async () => {},
    removeVolumeForStage: () => {}
  };
  const dims = [4, 4, 4];
  const t1Data = new Float32Array(64);
  for (let i = 0; i < t1Data.length; i++) t1Data[i] = i + 1;
  const maskData = new Uint8Array(64);
  maskData.fill(1);
  const sourceAffine = [
    1, 0.15, 0, 4,
    0, 1, 0.2, -3,
    0, 0, 1, 2
  ];
  const fixedMniAffine = [
    1, 0, 0, -2,
    0, 1, 0, -2,
    0, 0, 1, -2
  ];
  app.structuralFile = makeNiftiFile('source-oblique.nii', writeNifti1(t1Data, {
    dims,
    spacing: [1, 1, 1],
    affine: sourceAffine,
    description: 'synthetic oblique source'
  }));
  app.brainmaskFile = makeNiftiFile('source-mask.nii', writeNifti1(maskData, {
    dims,
    spacing: [1, 1, 1],
    affine: sourceAffine,
    description: 'synthetic source mask'
  }));
  const sourceBrainmaskFile = app.brainmaskFile;
  const sourceStructuralFile = app.structuralFile;
  const mni160Buffer = writeNifti1(new Uint8Array(64), {
    dims,
    spacing: [1, 1, 1],
    affine: fixedMniAffine,
    description: 'synthetic fixed lnm-mni160'
  });

  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.caches = undefined;
  const fetched = [];
  globalThis.fetch = async (url) => {
    const href = String(url);
    fetched.push(href);
    if (href.includes('manifest.json')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            atlasAssets: [{
              id: 'lnm-mni160',
              sourceUrl: 'https://example.test/prealign-mni160.nii',
              cacheKey: 'lnm-mni160-prealign-test',
              dims,
              supportStatus: 'supported'
            }]
          };
        }
      };
    }
    if (href === 'https://example.test/prealign-mni160.nii') {
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return mni160Buffer; }
      };
    }
    throw new Error(`unexpected fetch in prealign test: ${href}`);
  };

  try {
    await app.prealignToMni160();
    const structural = decodeNiftiForTest(await app.structuralFile.arrayBuffer());
    const brainmask = decodeNiftiForTest(await app.brainmaskFile.arrayBuffer());
    assert.equal(app.nativeBrainmaskFile, sourceBrainmaskFile,
      'prealign must preserve the native-space brain mask for lesion-mask review overlays');
    assert.deepEqual(structural.dims, dims,
      'prealigned structural must use the fixed lnm-mni160 dims');
    assert.deepEqual(brainmask.dims, dims,
      'prealigned brainmask must use the fixed lnm-mni160 dims');
    assertAffineClose(structural.header.affine, [
      [1, 0, 0, -2],
      [0, 1, 0, -2],
      [0, 0, 1, -2],
      [0, 0, 0, 1]
    ], 'prealigned structural header must be fixed lnm-mni160');
    assertAffineClose(brainmask.header.affine, [
      [1, 0, 0, -2],
      [0, 1, 0, -2],
      [0, 0, 1, -2],
      [0, 0, 0, 1]
    ], 'prealigned brainmask header must be fixed lnm-mni160');

    // A confirmation may prealign, but loses that permission when another
    // mask review takes over, even though the subject's pipeline is current.
    app.structuralFile = sourceStructuralFile;
    app.brainmaskFile = sourceBrainmaskFile;
    app.maskReviewActive = true;
    const owner = app.owner('pipeline', 'mask');
    const read = sourceStructuralFile.arrayBuffer.bind(sourceStructuralFile);
    let releaseRead;
    sourceStructuralFile.arrayBuffer = async () => {
      await new Promise(resolve => { releaseRead = resolve; });
      return read();
    };
    const alignment = app.prealignToMni160({ confirming: true, assertCurrent: owner });
    app.beginImport('mask');
    releaseRead();
    await assert.rejects(alignment, { name: 'AbortError' }, 'a replaced confirmation cannot prealign the next review');
    assert.equal(app.structuralFile, sourceStructuralFile, 'the replacement review keeps its structural image');
    assert.equal(app.maskReviewActive, true, 'the replacement review stays open');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  }
}

// ---- Test 20: subject-space Yeo atlas QC uses the fixed MNI160 grid and
//      requests a label-preserving inverse warp ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const mni160Data = new Uint8Array(2 * 2 * 2);
  const yeoData = new Uint8Array(5 * 5 * 5);
  yeoData[0] = 7;
  const affine = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
  ];
  const mni160Buffer = writeNifti1(mni160Data, {
    dims: [2, 2, 2],
    spacing: [1, 1, 1],
    affine,
    description: 'synthetic lnm-mni160'
  });
  const yeoBuffer = writeNifti1(yeoData, {
    dims: [5, 5, 5],
    spacing: [1, 1, 1],
    affine,
    description: 'synthetic Yeo atlas'
  });
  const projectedAtlasBuffer = writeNifti1(new Uint8Array([7, 0, 0, 0, 0, 0, 0, 0]), {
    dims: [2, 2, 2],
    spacing: [1, 1, 1],
    affine,
    description: 'synthetic subject-space atlas'
  });

  app.structuralFile = makeNiftiFile('lnm-prealign-t1.nii', mni160Buffer);
  app.selectedAtlasOptionId = 'yeo7';
  app.hasRegistrationDisplacement = true;
  let inverseSettings = null;
  app.executor = {
    runInverseWarpMask: async (settings) => {
      inverseSettings = settings;
      queueMicrotask(() => {
        app.handleStageData({ stage: 'atlas-patient', niftiData: projectedAtlasBuffer });
        app.handleStepComplete('inverse-warp-mask');
      });
    }
  };
  const renderedStacks = [];
  app.viewerController = {
    loadVolumeStack: async (entries) => { renderedStacks.push(entries); },
    setStageVisible: () => true
  };

  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.caches = undefined;
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes('manifest.json')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            atlasAssets: [
              {
                id: 'lnm-mni160',
                sourceUrl: 'https://example.test/qc-mni160.nii',
                cacheKey: 'lnm-mni160-qc-test',
                dims: [2, 2, 2],
                supportStatus: 'supported'
              },
              {
                id: 'yeo7-2mm',
                sourceUrl: 'https://example.test/qc-yeo7.nii',
                cacheKey: 'yeo7-qc-test',
                dims: [5, 5, 5],
                supportStatus: 'supported'
              }
            ]
          };
        }
      };
    }
    if (href === 'https://example.test/qc-mni160.nii') {
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return mni160Buffer; }
      };
    }
    if (href === 'https://example.test/qc-yeo7.nii') {
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return yeoBuffer; }
      };
    }
    throw new Error(`unexpected fetch in atlas QC test: ${href}`);
  };

  try {
    await app.showSubjectSpaceAtlas();
    assert.ok(app.patientAtlasFile,
      'subject-space atlas QC must store the projected atlas file');
    assert.equal(inverseSettings.stage, 'atlas-patient',
      'subject-space atlas QC must use the atlas-patient stage');
    assert.equal(inverseSettings.labelMap, true,
      'subject-space atlas QC must request label-preserving inverse warp');
    assert.deepEqual(inverseSettings.maskDims, [2, 2, 2],
      'subject-space atlas QC must inverse-warp from the fixed lnm-mni160 grid');
    assert.equal(new Uint8Array(inverseSettings.maskBuffer)[0], 7,
      'Yeo labels must survive the Yeo-grid to MNI160 resample before inverse warp');
    const atlasEntry = renderedStacks.at(-1).find(entry => entry.stage === 'atlas-qc');
    assert.ok(atlasEntry, 'patient viewer stack must include the atlas QC layer');
    assert.equal(atlasEntry.colormap, 'lnm-yeo7',
      'atlas QC layer must use the Yeo label colormap');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  }
}

// ---- Test 21: Atlas selection drives overlap metadata, labels, and bridge grid ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const schaeferData = new Uint8Array([1, 2, 0, 0, 0, 0, 0, 0]);
  const lesionData = new Uint8Array([1, 1, 0, 0, 0, 0, 0, 0]);
  const smallAffine = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
  ];
  const schaeferAtlasBuffer = writeNifti1(schaeferData, {
    dims: [2, 2, 2],
    spacing: [1, 1, 1],
    affine: smallAffine,
    description: 'synthetic Schaefer atlas'
  });
  const lesionAtlasBuffer = writeNifti1(lesionData, {
    dims: [2, 2, 2],
    spacing: [1, 1, 1],
    affine: smallAffine,
    description: 'synthetic atlas-grid lesion'
  });
  const lesion160 = new Uint8Array(160 * 160 * 192);
  lesion160[0] = 1;
  const lesion160Buffer = writeNifti1(lesion160, {
    dims: [160, 160, 192],
    spacing: [1, 1, 1],
    affine: smallAffine,
    description: 'synthetic confirmed lesion'
  });
  const warpedMniBuffer = writeNifti1(lesionData, {
    dims: [2, 2, 2],
    spacing: [1, 1, 1],
    affine: smallAffine,
    description: 'synthetic warped lesion'
  });
  const fcShardData = new Float32Array(16);
  for (let v = 0; v < 8; v++) {
    fcShardData[v] = 10;
    fcShardData[8 + v] = 20;
  }
  const fcIndex = {
    shape: [2, 2, 2, 2],
    voxelsPerMap: 8,
    dtype: 'float32',
    voxelOrder: 'nifti',
    atlasAssetId: 'schaefer400-7n-4mm',
    atlasResolutionMm: 4,
    channelLabels: {
      1: 'LH_Vis_1',
      2: 'RH_Default_2'
    },
    shards: [{
      id: '001-002',
      sourceUrl: 'https://example.test/schaefer-fc-shard-001-002.bin',
      cacheKey: 'schaefer-fc-shard-test',
      channelLabels: ['1', '2']
    }]
  };
  const schaeferProfileJson = {
    id: 'schaefer400-neurosynth-v7-function-profiles',
    sourceLabel: 'Neurosynth v7 via NiMARE (parcel-wise Schaefer ROI decode)',
    method: 'NiMARE ROIAssociationDecoder',
    networkProfiles: {
      LH_Vis_1: [{ term: 'visual', score: 0.8, rank: 1 }],
      RH_Default_2: [{ term: 'language', score: 0.7, rank: 1 }]
    }
  };
  const dom = new JSDOM();
  const tableEl = dom.window.document.createElement('table');
  const downloadEl = { disabled: true };
  const networkDownloadEl = { disabled: true };
  const coverageEl = { textContent: '', classList: makeClassList(['hidden']) };
  const emptyResultEl = { classList: makeClassList(['hidden']) };
  const emptyTableEl = { innerHTML: '' };
  const directProfileTableEl = dom.window.document.createElement('table');
  const resultsSection = { classList: makeClassList(['collapsed']) };
  const restoreDocument = useMockElements({
    atlasSelect: { value: 'yeo7', options: [], addEventListener: () => {} },
    networkOverlapTable: tableEl,
    downloadOverlapCsv: downloadEl,
    downloadNetworkMapButton: networkDownloadEl,
    outsideAtlasWarning: coverageEl,
    affectedNetworkResults: emptyResultEl,
    affectedNetworkTable: emptyTableEl,
    mapFunctionProfileResults: emptyResultEl,
    mapFunctionProfileTable: emptyTableEl,
    directFunctionProfileResults: emptyResultEl,
    directFunctionProfileTable: directProfileTableEl,
    resultsSection
  });
  const originalCreateElement = globalThis.document.createElement;
  globalThis.document.createElement = tag => dom.window.document.createElement(tag);

  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.caches = undefined;
  const selectableAtlasFetched = [];
  globalThis.fetch = async (url) => {
    const href = String(url);
    selectableAtlasFetched.push(href);
    if (href.includes('manifest.json')) {
      return {
        ok: true,
        status: 200,
        async json() {
          const schaeferAtlasEntry = {
            sourceUrl: 'https://example.test/schaefer400.nii',
            cacheKey: 'schaefer400-test',
            dims: [2, 2, 2],
            resolutionMm: 1,
            supportStatus: 'supported',
            parcelLabels: {
              1: 'LH_Vis_1',
              2: 'RH_Default_2'
            },
            networkLabels: {
              1: 'Visual',
              2: 'Default'
            }
          };
          return {
            atlasAssets: [{
              id: 'schaefer400-7n-2mm',
              ...schaeferAtlasEntry
            }, {
              id: 'schaefer400-7n-4mm',
              ...schaeferAtlasEntry,
              sourceUrl: 'https://example.test/schaefer400-4mm.nii',
              cacheKey: 'schaefer400-4mm-test',
              resolutionMm: 4
            }],
            connectomeAssets: [{
              id: 'schaefer400-fc-pack-development-n155-4mm',
              sourceUrl: 'https://example.test/schaefer-fc.index.json',
              indexSourceUrl: 'https://example.test/schaefer-fc.index.json',
              cacheKey: 'schaefer-fc-test',
              supportStatus: 'supported',
              atlasAssetId: 'schaefer400-7n-4mm',
              atlasResolutionMm: 4,
              dtype: 'float32',
              voxelOrder: 'nifti',
              weightSource: 'parcel',
              channelCount: 2
            }],
            annotationAssets: [{
              id: 'schaefer400-neurosynth-v7-function-profiles',
              sourceUrl: 'https://example.test/schaefer400-function-profiles.json',
              cacheKey: 'schaefer400-function-profiles-test',
              supportStatus: 'supported'
            }]
          };
        }
      };
    }
    if (href === 'https://example.test/schaefer400.nii') {
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return schaeferAtlasBuffer; }
      };
    }
    if (href === 'https://example.test/schaefer400-4mm.nii') {
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return schaeferAtlasBuffer; }
      };
    }
    if (href === 'https://example.test/schaefer-fc.index.json') {
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(fcIndex)).buffer; }
      };
    }
    if (href === 'https://example.test/schaefer-fc-shard-001-002.bin') {
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return fcShardData.buffer; }
      };
    }
    if (href === 'https://example.test/schaefer400-function-profiles.json') {
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(schaeferProfileJson)).buffer; }
      };
    }
    throw new Error(`unexpected fetch in selectable-atlas test: ${href}`);
  };

  try {
    app.handleAtlasSelectionChange('schaefer400');
    const option = app.getAtlasOption();
    assert.equal(option.overlapAtlasAssetId, 'schaefer400-7n-2mm',
      'Atlas selection must change the overlap atlas asset');
    assert.equal(option.connectomeAssetId, 'schaefer400-fc-pack-development-n155-4mm',
      'Atlas selection must change the connectome asset');
    assert.equal(option.weightSource, 'parcel',
      'Atlas selection must change the FC weighting mode to parcel for Schaefer');

    app.lesionFile = tagSpatialFile(makeNiftiFile('lesion-wrong-grid.nii', lesionAtlasBuffer), {
      space: atlasVolumeSpace('yeo7-mni2mm'),
      dims: [2, 2, 2],
      affine: [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1]
      ]
    });
    await assert.rejects(
      () => app.runAtlasOverlap(),
      /Direct lesion overlap: expected atlas:schaefer400-7n-2mm, got atlas:yeo7-mni2mm/,
      'direct overlap must reject a lesion tagged for a different atlas grid'
    );

    app.lesionFile = makeNiftiFile('lesion-schaefer-grid.nii', lesionAtlasBuffer);
    const resultsTab = { disabled: true };
    const originalQuerySelector = globalThis.document.querySelector;
    globalThis.document.querySelector = selector => (
      selector === '.view-tab[data-view="results"]' ? resultsTab : originalQuerySelector(selector)
    );
    try {
      await app.runAtlasOverlap();
    } finally {
      globalThis.document.querySelector = originalQuerySelector;
    }
    assert.equal(resultsSection.classList.contains('collapsed'), false,
      'successful overlap must reveal the Results panel');
    assert.equal(resultsTab.disabled, false, 'a computed overlap enables the Results view');
    assert.deepEqual(
      app.overlapResult.summary.networks.map(row => row.network),
      ['LH_Vis_1', 'RH_Default_2'],
      'Schaefer overlap table data must use parcel labels, not Yeo network names'
    );
    assert.equal(downloadEl.disabled, false,
      'atlas overlap must enable CSV export after the selected-atlas table is populated');
    await app._functionalProfileRenderPromise;
    assert.ok(directProfileTableEl.textContent.includes('Neurosynth v7 via NiMARE (parcel-wise Schaefer ROI decode)'),
      'Schaefer direct overlap must render its functional-profile source label');
    assert.ok(directProfileTableEl.textContent.includes('Atlas label drivers'),
      `Schaefer direct overlap must use atlas-label functional-profile driver copy; got ${directProfileTableEl.textContent}`);
    assert.ok(directProfileTableEl.textContent.includes('language') || directProfileTableEl.textContent.includes('visual'),
      'Schaefer direct overlap must rank terms from parcel-label profiles');
    {
      const views = [];
      const setViewerView = app.setViewerView;
      const updateDirectFunctionProfile = app.updateDirectFunctionProfile;
      let releaseProfile;
      app.setViewerView = view => views.push(view);
      app.updateDirectFunctionProfile = () => new Promise(resolve => { releaseProfile = resolve; });
      let settled = false;
      const run = app.runAtlasOverlap({ showResults: true }).then(() => { settled = true; });
      for (let i = 0; i < 50 && !releaseProfile; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
      assert.ok(releaseProfile, 'manual overlap must reach the functional-profile load');
      assert.deepEqual(views, ['results'],
        'manual overlap must open Results as soon as the overlap table is ready');
      assert.equal(settled, false, 'the functional profile is still loading when Results opens');
      releaseProfile();
      await run;
      app.setViewerView = setViewerView;
      app.updateDirectFunctionProfile = updateDirectFunctionProfile;
    }
    {
      const ensureFunctionProfiles = app.ensureFunctionProfiles;
      const loaded = await ensureFunctionProfiles.call(app);
      let releaseProfiles;
      app.ensureFunctionProfiles = () => new Promise(resolve => { releaseProfiles = () => resolve(loaded); });
      const directTable = globalThis.document.getElementById('directFunctionProfileTable');
      const render = app.updateDirectFunctionProfile();
      for (let i = 0; i < 50 && !releaseProfiles; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
      assert.ok(releaseProfiles, 'the functional profile render must reach the profile load');
      app.clearDerivedResults();
      const rowsAfterReset = directTable?.querySelectorAll?.('tbody tr').length ?? 0;
      releaseProfiles();
      assert.equal(await render, null, 'a profile load that finishes after a reset must not render');
      assert.equal(directTable?.querySelectorAll?.('tbody tr').length ?? 0, rowsAfterReset,
        'a stale profile load must not restore the previous associations');
      app.ensureFunctionProfiles = ensureFunctionProfiles;
      await app.runAtlasOverlap();
      await app._functionalProfileRenderPromise;
    }
    let fcStack = null;
    app.viewerController = {
      loadVolumeStack: async entries => { fcStack = entries; },
      getVolumeIndexForStage: () => null
    };
    await app.runFcNetworkMap();
    assert.deepEqual(app.networkMapDims, [2, 2, 2],
      'Schaefer FC map must use the affected-map atlas grid');
    assert.equal(app.networkMapData[0], 15,
      'Schaefer FC map must weight the selected parcel channels');
    assert.equal(networkDownloadEl.disabled, false,
      'supported Schaefer FC must enable network-map download');
    assert.ok(selectableAtlasFetched.includes('https://example.test/schaefer-fc.index.json'),
      'supported Schaefer FC must fetch the lazy index');
    assert.ok(selectableAtlasFetched.includes('https://example.test/schaefer-fc-shard-001-002.bin'),
      'supported Schaefer FC must fetch the shard containing lesion-hit parcels');
    assert.ok(!selectableAtlasFetched.includes('https://example.test/schaefer-fc.bin'),
      'supported Schaefer FC must not fetch a whole-pack binary');
    assert.equal(fcStack?.at(-1)?.stage, 'network-map',
      'supported Schaefer FC must render the network-map overlay on the atlas grid');
    assert.equal(fcStack?.some(entry => entry.stage === 'lesion'), false,
      'Schaefer FC display must skip the 2 mm overlap lesion on the 4 mm FC-map grid');
    assert.ok(
      app._messages.some(m => /Lesion overlay skipped on network map: Network-map lesion overlay: base is in atlas:schaefer400-7n-4mm, overlay is in atlas:schaefer400-7n-2mm/.test(m)),
      `Schaefer FC display must explain skipped cross-grid lesion overlay; got ${app._messages.join(' | ')}`
    );

    const nonemptyOverlap = app.overlapResult;
    {
      const lesion = app.lesionFile;
      let release;
      app.lesionFile = { name: lesion.name, arrayBuffer: () => new Promise(resolve => { release = resolve; }) };
      const overlap = app.runAtlasOverlap();
      await waitForMicrotaskCondition(() => release, 'overlap must reach the lesion read', 100);
      app.invalidatePipeline('cancelled overlap');
      release(lesionAtlasBuffer);
      await assert.rejects(overlap, { name: 'AbortError' });
      assert.equal(app.overlapResult, nonemptyOverlap, 'cancelled overlap must not publish another result');
      app.lesionFile = lesion;

      const manifest = await app.ensureManifest();
      const ensureManifest = app.ensureManifest;
      app.ensureManifest = () => new Promise(resolve => { release = resolve; });
      const map = app.runFcNetworkMap();
      app.invalidatePipeline('cancelled network map');
      release(manifest);
      await assert.rejects(map, { name: 'AbortError' });
      app.ensureManifest = ensureManifest;
    }
    {
      const overlapRun = app.runAtlasOverlap();
      app.clearDerivedResults();
      assert.deepEqual(await overlapRun, { stopPipeline: true },
        'an overlap whose case or atlas changed while it loaded must stop the pipeline');
      assert.equal(app.overlapResult, null, 'and must not publish its result');
      assert.match(app._messages.at(-1), /Overlap discarded: the case or atlas changed/);

      app.overlapResult = nonemptyOverlap;
      const mapRun = app.runFcNetworkMap();
      app.clearDerivedResults();
      assert.deepEqual(await mapRun, { stopPipeline: true },
        'a network map whose case or atlas changed while it loaded must stop the pipeline');
      assert.equal(app.networkMapData, null, 'and must not publish its map');
      assert.match(app._messages.at(-1), /Network map discarded: the case or atlas changed/);

      const viewerController = app.viewerController;
      const updateDirectFunctionProfile = app.updateDirectFunctionProfile;
      app.updateDirectFunctionProfile = async () => { app.clearDerivedResults(); };
      assert.deepEqual(await app.runAtlasOverlap(), { stopPipeline: true },
        'a reset during the functional-profile load must stop the pipeline');
      app.updateDirectFunctionProfile = updateDirectFunctionProfile;

      for (const newerRunOwnsStage of [false, true]) {
        const removed = [];
        const stale = {
          ...viewerController,
          volumeFiles: [],
          loadVolumeStack: async entries => {
            stale.volumeFiles = entries.map(entry => entry.file);
            if (newerRunOwnsStage) stale.volumeFiles[entries.length - 1] = { name: 'newer-run-map.nii' };
            app.clearDerivedResults();
          },
          getVolumeIndexForStage: stage => (stage === 'network-map' ? stale.volumeFiles.length - 1 : null),
          removeVolumeForStage: stage => removed.push(stale.volumeFiles[stale.getVolumeIndexForStage(stage)].name)
        };
        app.viewerController = stale;
        app.overlapResult = nonemptyOverlap;
        assert.deepEqual(await app.runFcNetworkMap(), { stopPipeline: true },
          'a reset while the network map is displayed must stop the pipeline');
        assert.equal(networkDownloadEl.disabled, true, 'and must not re-enable the cleared download');
        assert.deepEqual(removed, newerRunOwnsStage ? [] : ['lnm-network-map.nii'],
          newerRunOwnsStage
            ? 'a stale run must leave a newer run\'s network map in place'
            : 'a stale run must remove its own network map from the viewer');
      }
      app.viewerController = viewerController;
    }
    for (const atlasId of ['yeo7', 'schaefer400']) {
      app.overlapResult = {
        atlasOption: app.atlasOptions.find(option => option.id === atlasId),
        parcelResult: { parcels: [] }
      };
      const downloadsBefore = selectableAtlasFetched.length;
      await app.runFcNetworkMap();
      assert.equal(selectableAtlasFetched.length, downloadsBefore, 'empty atlas overlap must skip FC downloads');
      assert.match(app._messages.at(-1), /No labelled .* parcels overlap the lesion; network map skipped/);
    }
    app.overlapResult = nonemptyOverlap;

    app.lesionMaskFile = makeNiftiFile('confirmed-lesion.nii', lesion160Buffer);
    app.lesionMaskConfirmed = true;
    app.structuralFile = makeNiftiFile('structural.nii', lesion160Buffer);
    let baseLoads = 0;
    let overlayLoads = 0;
    app.viewerController = {
      loadBaseVolume: async () => { baseLoads += 1; },
      removeVolumeForStage: () => false,
      loadOverlay: async () => { overlayLoads += 1; },
      getVolumeIndexForStage: () => null
    };
    app.executor = {
      runWarpMask: async () => {
        queueMicrotask(() => {
          app.handleStageData({ stage: 'mni-lesion', niftiData: warpedMniBuffer });
        });
      }
    };
    const bridgeFile = await app.applyRegistrationToLesion();
    assert.equal(app.overlapResult, null,
      'a re-warped lesion must drop the overlap computed from the previous lesion');
    assert.equal(bridgeFile.name, 'lnm-lesion-schaefer400.nii',
      'registration bridge output filename must reflect the selected atlas');
    const bridged = decodeNiftiForTest(await bridgeFile.arrayBuffer());
    assert.deepEqual(bridged.dims, [2, 2, 2],
      'registration bridge must resample the warped lesion onto the selected atlas grid');
    assert.equal(baseLoads + overlayLoads, 0,
      'atlas-grid lesion masks must not be rendered on the patient structural viewer stack');
  } finally {
    globalThis.document.createElement = originalCreateElement;
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
    restoreDocument();
  }
}

// ---- Knowledge-base evidence: approved only, or approved + unreviewed drafts ----
{
  const app = makeApp();
  let release;
  app.ensureManifest = () => new Promise(resolve => { release = resolve; });
  const drafts = app.handleKbEvidenceChange('drafts');
  await app.handleKbEvidenceChange('off');
  release({
    kbReport: { annotationAssetId: 'approved', draftsAnnotationAssetId: 'drafts' },
    annotationAssets: [{ id: 'drafts', supportStatus: 'supported' }]
  });
  await drafts;
  assert.equal(app.kbEvidence, 'off', 'late evidence preparation must not undo a newer selection');
}

{
  const withDrafts = {
    kbReport: { annotationAssetId: 'aphasia-kb', draftsAnnotationAssetId: 'aphasia-kb-drafts' },
    annotationAssets: [{ id: 'aphasia-kb', supportStatus: 'supported' }, { id: 'aphasia-kb-drafts', supportStatus: 'supported' }],
  };
  const app = makeApp();
  app.ensureManifest = async () => withDrafts;
  let reruns = 0;
  app.runKbReport = async () => { reruns += 1; };
  assert.equal(app.kbEvidence, 'approved', 'the report starts with approved findings only');
  app.knowledgeBase = { kb: {}, entry: {}, evidence: 'approved' };
  await app.handleKbEvidenceChange('drafts');
  assert.equal(app.kbEvidence, 'drafts');
  assert.equal(app.knowledgeBase, null, 'the other export is loaded on the next report');
  assert.equal(reruns, 0, 'no report shown yet: nothing to recompute');
  app.kbReport = { result: {} };
  await app.handleKbEvidenceChange('approved');
  assert.equal(app.kbEvidence, 'approved');
  assert.equal(reruns, 1, 'a shown report is recomputed with the chosen evidence');
  await app.handleKbEvidenceChange('approved');
  assert.equal(reruns, 1, 'choosing the current level does nothing');

  await app.handleKbEvidenceChange('off');
  assert.equal(app.kbEvidence, 'off');
  assert.equal(reruns, 1, 'disabling evidence does not compute it');
  await app.handleKbEvidenceChange('approved');
  assert.equal(reruns, 2, 'enabling evidence restores the report');
  const skipped = makeApp();
  skipped.kbEvidence = 'off';
  skipped.ensureManifest = () => { throw new Error('disabled KB must not fetch assets'); };
  await skipped.runKbReport();

  const pending = makeApp();
  pending.lesionFile = { arrayBuffer: () => { throw new Error('disabled KB must stop before decoding'); } };
  let finishManifest;
  pending.ensureManifest = () => new Promise(resolve => { finishManifest = resolve; });
  const loading = pending.runKbReport();
  await pending.handleKbEvidenceChange('off');
  finishManifest(withDrafts);
  await loading;
  assert.equal(pending.kbReport, null, 'disabling an in-flight report prevents publication');

  const select = { value: 'drafts', querySelector: () => option };
  const option = { disabled: false };
  const restore = useMockElements({ kbEvidenceSelect: select });
  try {
    const noDrafts = makeApp();
    noDrafts.ensureManifest = async () => ({ kbReport: { annotationAssetId: 'aphasia-kb' }, annotationAssets: [{ id: 'aphasia-kb', supportStatus: 'supported' }] });
    await noDrafts.handleKbEvidenceChange('drafts');
    assert.equal(noDrafts.kbEvidence, 'approved', 'a build without the drafts export stays on approved findings');
    assert.equal(select.value, 'approved');
    assert.equal(option.disabled, true, 'and disables the drafts option');
    assert.match(noDrafts._messages.at(-1), /no knowledge-base export with drafts/);
  } finally {
    restore();
  }
}

console.log('lnm-app behavior OK: dispatch + precondition + explicit-start + split-log routing + worker-wait + manual mask review/upload/approval-banner/download/confirm/native-overlay/resume + threshold-preview/projection + selectable atlas + subject-atlas QC + advanced atlas-QC button + registration QC modes/blend + affected-network labels + functional profiles + layer-toggle + min-cluster input/table-filter + top-percent + auto-promote + coverage-note + version-label + kb-evidence + MNI160 threshold-resample/header cases.');

// Explicit preparation/acceptance/reporting boundaries.
{
  const app = makeApp();
  app.structuralFile = { name: 'anatomy.nii' };
  app.ensureStructuralForDiffusion = async () => {};
  const runs = [];
  app._runPipelineWithStatus = async pipeline => {
    runs.push(pipeline.stages.map(stage => stage.module));
    app._pendingMaskResume = { pipeline, nextStageIndex: 3 };
    return 'paused';
  };
  await app.runLesionPreparation();
  assert.deepEqual(runs[0], ['brain-extraction', 'prealign', 'inference-pipeline']);
  assert.equal(app._pendingMaskResume, null, 'mask acceptance cannot start reporting');
  await app.runReportingAnalysis();
  assert.equal(runs.length, 1, 'unaccepted masks cannot be reported');
  app.lesionMaskConfirmed = true;
  await app.runReportingAnalysis();
  assert.deepEqual(runs[1], ['registration', 'parcel-overlap', 'fc-weighted-sum', 'threshold', 'kb-report']);
  app.confirmedNativeLesionFile = {};
  let loaded = false;
  app.renderConfirmedNativeLesionOverlay = async () => { loaded = true; };
  app.viewerLayerVisibility.lesion = false;
  app.refreshViewerLayerControls = () => {};
  app.centerCrosshairOnLesion = () => {};
  app.setViewerView = view => { app.viewerView = view; };
  await app.showScanConfirmation();
  assert.equal(loaded, true, 'confirmation reloads the real native mask');
  assert.equal(app.viewerLayerVisibility.lesion, true);
  assert.equal(app.viewerView, 'multiplanar', 'confirmation uses the interactive canvas');
}

// NiiVue exposes native dimensions on hdr, and no vox2mm instance method.
{
  const app = makeApp();
  let draws = 0;
  app.nv = {
    volumes: [null, {
      img: new Uint8Array([1, 0, 0, 1]),
      hdr: { dims: [3, 4, 1, 1], affine: [[2, 0, 0, 10], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]] }
    }],
    scene: {},
    mm2frac: mm => mm,
    drawScene: () => { draws++; }
  };
  app.viewerController = { getVolumeIndexForStage: stage => stage === 'segmentation' ? 1 : null };
  assert.equal(app.centerCrosshairOnLesion(), true);
  assert.deepEqual(app.nv.scene.crosshairPos, [10, 0, 0], 'center on foreground, not the empty midpoint');
  assert.equal(draws, 1, 'centering redraws the visible scan');
}

// ---- Arterial territories direct-overlap behavior, affine guard, denominators, and switching ----
{
  const app = makeApp();
  const dom = new JSDOM();
  const tableEl = dom.window.document.createElement('table');
  const helpEl = { textContent: '' };
  const coverageEl = { textContent: '', classList: makeClassList(['hidden']) };
  const thresholdControlsEl = { classList: makeClassList([]) };
  const thresholdSummaryEl = { textContent: '' };
  const resultsSection = { classList: makeClassList(['collapsed']) };
  const downloadOverlapCsv = { disabled: true };
  const emptyResultEl = { classList: makeClassList(['hidden']) };
  const emptyTableEl = { innerHTML: '' };
  const minClusterEl = { value: '0' };
  const restoreDocument = useMockElements({
    networkOverlapTable: tableEl,
    directOverlapHelp: helpEl,
    outsideAtlasWarning: coverageEl,
    thresholdControls: thresholdControlsEl,
    networkThresholdSummary: thresholdSummaryEl,
    networkThresholdMinCluster: minClusterEl,
    resultsSection,
    downloadOverlapCsv,
    affectedNetworkResults: emptyResultEl,
    affectedNetworkTable: emptyTableEl,
    mapFunctionProfileResults: emptyResultEl,
    mapFunctionProfileTable: emptyTableEl,
    directFunctionProfileResults: emptyResultEl,
    directFunctionProfileTable: emptyTableEl
  });
  const originalCreateElement = globalThis.document.createElement;
  globalThis.document.createElement = tag => dom.window.document.createElement(tag);
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.caches = undefined;

  // 2x2x2 synthetic arterial atlas at FSL-style affine: label 7 (Left MCA Frontal), label 8 (Right MCA Frontal), 0 (ventricle/unlabeled).
  const atlasAffine = [
    -1, 0, 0, 90,
    0, 1, 0, -126,
    0, 0, 1, -72
  ];
  const shiftedAffine = [
    -1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
  ];
  const atlasBuf = writeNifti1(new Uint8Array([7, 7, 7, 7, 8, 8, 0, 0]), {
    dims: [2, 2, 2],
    spacing: [1, 1, 1],
    affine: atlasAffine
  });
  const mockManifest = {
    atlasAssets: [{
      id: 'arterial-territories-mni152-1mm',
      sourceUrl: 'https://example.test/arterial.nii',
      cacheKey: 'arterial-test',
      dims: [2, 2, 2],
      resolutionMm: 1,
      supportStatus: 'supported',
      parcelLabels: {
        7: 'Left Middle Cerebral Artery (Frontal)',
        8: 'Right Middle Cerebral Artery (Frontal)'
      }
    }]
  };

  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes('manifest.json')) {
      return { ok: true, status: 200, async json() { return mockManifest; } };
    }
    if (href === 'https://example.test/arterial.nii') {
      return { ok: true, status: 200, async arrayBuffer() { return atlasBuf.slice(0); } };
    }
    throw new Error(`Unexpected fetch URL in arterial behavior test: ${href}`);
  };

  app.viewerController = {
    loadBaseVolume: async () => {},
    loadOverlay: async () => {},
    removeVolumeForStage: () => {},
    setViewType: () => {}
  };
  app.refreshViewerLayerControls = () => {};
  app.renderMethodSummary = () => {};

  try {
    // 1. Switching from Schaefer400 to arterial clears stale connectivity state and hides thresholdControls.
    app.selectedAtlasOptionId = 'schaefer400';
    app.networkMapData = new Float32Array([1, 2]);
    app.networkMapFile = { name: 'stale-fc.nii' };
    app.thresholdedMaskFile = { name: 'stale-thresh.nii' };
    app.affectedNetworkResult = { summary: { networks: [{ network: 'LH_Vis_1', voxelsInLesion: 5, fractionOfLesion: 1 }] } };
    app.handleAtlasSelectionChange('arterial');
    assert.equal(app.selectedAtlasOptionId, 'arterial');
    assert.equal(app.networkMapData, null, 'switching to arterial clears stale networkMapData');
    assert.equal(app.networkMapFile, null, 'switching to arterial clears stale networkMapFile');
    assert.equal(app.thresholdedMaskFile, null, 'switching to arterial clears stale thresholdedMaskFile');
    assert.equal(app.affectedNetworkResult, null, 'switching to arterial clears stale affectedNetworkResult');
    assert.equal(thresholdControlsEl.classList.contains('hidden'), true, 'direct-overlap-only arterial hides threshold controls');
    assert.equal(app.getAtlasColormap(), null, 'arterial uses neutral fallback colormap');

    // 2. Same-shape shifted-affine upload must be rejected without tagging it in arterial atlas space.
    const shiftedBuf = writeNifti1(new Uint8Array([1, 1, 0, 0, 0, 0, 0, 0]), {
      dims: [2, 2, 2],
      spacing: [1, 1, 1],
      affine: shiftedAffine
    });
    const shiftedFile = { name: 'shifted-origin.nii', arrayBuffer: async () => shiftedBuf.slice(0) };
    await app.setLesion(shiftedFile);
    assert.equal(getSpatialMetadata(shiftedFile)?.space, undefined, 'setLesion does not prematurely stamp an unverified atlas space');
    assert.equal(await app._lesionFileMatchesAtlasGrid(), false, 'grid matcher rejects same-shape shifted affine');
    const rejected = await app.runAtlasOverlap();
    assert.deepEqual(rejected, { stopPipeline: true }, 'mismatched affine stops pipeline');
    assert.equal(app.overlapResult, null, 'mismatched affine publishes no overlapResult');
    assert.equal(getSpatialMetadata(shiftedFile)?.space, undefined, 'mismatched affine file stays untagged');
    assert.match(app._messages.at(-1), /Lesion affine does not match/);

    // 3. Matching affine with known Left/Right hits + unlabeled/ventricular voxels and visible min-cluster filtering.
    // Lesion hits: 2 of 4 Left MCA Frontal voxels, 1 of 2 Right MCA Frontal voxels, 1 unlabeled/ventricle voxel -> 4 total lesion voxels.
    const alignedBuf = writeNifti1(new Uint8Array([1, 1, 0, 0, 1, 0, 1, 0]), {
      dims: [2, 2, 2],
      spacing: [1, 1, 1],
      affine: atlasAffine
    });
    const alignedFile = { name: 'aligned-arterial.nii', arrayBuffer: async () => alignedBuf.slice(0) };
    await app.setLesion(alignedFile);
    assert.equal(await app._lesionFileMatchesAtlasGrid(), true, 'grid matcher accepts matching dims and affine');
    await app.runAtlasOverlap();
    assert.equal(getSpatialMetadata(alignedFile)?.space, 'atlas:arterial-territories-mni152-1mm');
    assert.ok(app.overlapResult, 'matching affine produces overlapResult');
    const summary = app.getDisplayOverlapSummary();
    assert.equal(summary.networks.length, 2, 'both Left and Right territories are reported at minCluster=0');
    assert.equal(summary.networks[0].network, 'Left Middle Cerebral Artery (Frontal)');
    assert.equal(summary.networks[0].voxelsInLesion, 2);
    assert.equal(summary.networks[0].fractionOfLesion, 0.5, 'Lesion % uses whole-lesion denominator (2/4)');
    assert.equal(app.overlapResult.networkSizes['Left Middle Cerebral Artery (Frontal)'], 4, 'ROI denominator is 4 voxels');
    assert.equal(summary.networks[1].network, 'Right Middle Cerebral Artery (Frontal)');
    assert.equal(summary.networks[1].voxelsInLesion, 1);
    assert.equal(summary.networks[1].fractionOfLesion, 0.25, 'Lesion % uses whole-lesion denominator (1/4)');
    // Raising the visible Min cluster size input filters the arterial table accordingly.
    minClusterEl.value = '2';
    assert.deepEqual(
      app.getDisplayOverlapSummary().networks.map(row => row.network),
      ['Left Middle Cerebral Artery (Frontal)'],
      'visible Min cluster size filter applies to arterial overlap rows'
    );
    minClusterEl.value = '0';
    assert.equal(coverageEl.classList.contains('hidden'), false, 'coverage warning shown for outside/ventricular voxels');
    assert.match(coverageEl.textContent, /^3 of 4 lesion voxels fall inside Arterial territories \(Liu et al\., 2023; 1 mm\); 1 are outside labeled arterial territory\.$/);
    assert.match(helpEl.textContent, /Thirty sided supra- and infratentorial arterial territories/);
    assert.match(helpEl.textContent, /1 mm³ per voxel/);
    assert.doesNotMatch(helpEl.textContent, /Cortical labels combine both hemispheres/, 'Harvard-Oxford copy must not leak onto arterial atlas');

    // Verify scoped help text for Schaefer vs Harvard-Oxford.
    assert.doesNotMatch(app.directOverlapHelpText(app.atlasOptions.find(o => o.id === 'schaefer400')), /Cortical labels combine both hemispheres/);
    assert.match(app.directOverlapHelpText(app.atlasOptions.find(o => o.id === 'harvardoxford')), /Cortical labels combine both hemispheres/);

    // Direct-overlap-only runFcNetworkMap skips cleanly without producing a network map (leaving kb-report able to run).
    const fcSkipped = await app.runFcNetworkMap();
    assert.equal(fcSkipped, undefined);
    assert.equal(app.networkMapFile, null);
    assert.match(thresholdSummaryEl.textContent, /direct overlap only/i);

    // 4. Ventricle-only (unlabeled-only) lesion reports 0 hit territories and all voxels outside labeled arterial territory.
    const ventBuf = writeNifti1(new Uint8Array([0, 0, 0, 0, 0, 0, 1, 1]), {
      dims: [2, 2, 2],
      spacing: [1, 1, 1],
      affine: atlasAffine
    });
    const ventFile = { name: 'ventricle-only.nii', arrayBuffer: async () => ventBuf.slice(0) };
    await app.setLesion(ventFile);
    await app.runAtlasOverlap();
    assert.equal(app.getDisplayOverlapSummary().networks.length, 0);
    assert.equal(coverageEl.classList.contains('hidden'), false);
    assert.match(coverageEl.textContent, /0 of 2 lesion voxels.*2 are outside labeled arterial territory\./);

    // 5. Non-finite (NaN / Infinity) sform coefficients must be rejected by both manual overlap and grid matcher.
    for (const badValue of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const badBuf = writeNifti1(new Uint8Array([1, 1, 0, 0, 0, 0, 0, 0]), {
        dims: [2, 2, 2],
        spacing: [1, 1, 1],
        affine: [-1, 0, 0, badValue, 0, 1, 0, -126, 0, 0, 1, -72]
      });
      const badFile = { name: `nonfinite-${badValue}.nii`, arrayBuffer: async () => badBuf.slice(0) };
      await app.setLesion(badFile);
      assert.equal(await app._lesionFileMatchesAtlasGrid(), false, `grid matcher rejects ${badValue} affine`);
      assert.deepEqual(await app.runAtlasOverlap(), { stopPipeline: true }, `runAtlasOverlap rejects ${badValue} affine`);
      assert.equal(app.overlapResult, null);
      assert.equal(getSpatialMetadata(badFile)?.space, undefined, `${badValue} affine file must not be stamped as atlas-aligned`);
    }

    // 6. Threshold stage on direct-overlap-only arterial atlas does NOT overwrite user's cutoff, keeping table and CSV in sync.
    minClusterEl.value = '2';
    await app.setLesion(alignedFile);
    await app.runAtlasOverlap();
    const beforeThreshold = app.getDisplayOverlapSummary().networks.map(row => row.network);
    await app._runStage({ module: 'threshold', defaults: { value: 5, symmetric: true, minClusterVoxels: 30 } });
    assert.equal(minClusterEl.value, '2', 'threshold stage must not reset direct-overlap voxel cutoff to 30');
    assert.deepEqual(
      app.getDisplayOverlapSummary().networks.map(row => row.network),
      beforeThreshold,
      'table and CSV cutoff remain identical after threshold stage'
    );

    // 7. Registration FOV clipping is disclosed in coverage note and method summary when unobserved voxels exist.
    app.registrationFovCoverage = {
      atlasId: 'arterial',
      totalLabeledVoxels: 1000,
      unobservedVoxels: 110497,
      unobservedFraction: 0.11,
      clippedRegions: [
        { label: 1, name: 'Left Anterior Cerebral Artery', unobservedVoxels: 35000, totalVoxels: 193012, unobservedFraction: 0.184 }
      ]
    };
    app.showAtlasCoverageNote(0, 4);
    assert.equal(coverageEl.classList.contains('hidden'), false, 'FOV clipping notice shows even when lesion has 0 outside voxels');
    assert.match(coverageEl.textContent, /Registration FOV limit \(MNI160 grid\): 110,497 labeled atlas voxels/);
    assert.match(coverageEl.textContent, /Left Anterior Cerebral Artery 18\.4%/);
    assert.match(app.describeMethod(), /110,497 labeled atlas voxels fall outside the MNI160 registration field of view/);
    assert.match(
      app.formatFovCoverageNote({ atlasId: 'schaefer400', unobservedVoxels: 10, clippedRegions: [{ name: 'LH_Default_PFC_1', unobservedFraction: 0.2 }] }),
      /full region volume\./,
      'non-arterial FOV note uses region wording rather than territory'
    );
    assert.match(
      app.formatFovCoverageStatus({ atlasId: 'schaefer400', unobservedVoxels: 10, clippedRegions: [{ name: 'LH_Default_PFC_1', unobservedFraction: 0.2 }] }),
      /\(1 region\)\./,
      'non-arterial FOV status uses region wording rather than territory'
    );

    // 8. Two-request queued QC race: arterial in-flight -> switch to Schaefer -> queue Schaefer before arterial replies.
    // Production runInverseWarpStage + handleStageData must discard the arterial bytes and accept the Schaefer bytes.
    app.selectedAtlasOptionId = 'arterial';
    app.structuralFile = tagSpatialFile({ name: 'patient-t1.nii' }, {
      space: VOLUME_SPACES.MNI160,
      dims: [2, 2, 2],
      affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
    });
    app.hasRegistrationDisplacement = true;
    const arterialQcBytes = new Uint8Array([0x11, 0x11, 0x11, 0x11]);
    const schaeferQcBytes = new Uint8Array([0x22, 0x22, 0x22, 0x22]);
    const arterialFov = {
      atlasId: 'arterial',
      totalLabeledVoxels: 1000,
      unobservedVoxels: 110497,
      unobservedFraction: 0.11,
      clippedRegions: [
        { label: 1, name: 'Left Anterior Cerebral Artery', unobservedVoxels: 35000, totalVoxels: 193012, unobservedFraction: 0.184 }
      ]
    };
    const schaeferFov = {
      atlasId: 'schaefer400',
      totalLabeledVoxels: 500,
      unobservedVoxels: 0,
      unobservedFraction: 0,
      clippedRegions: []
    };
    app.projectAtlasToMni160Grid = async () => {
      const option = app.getAtlasOption();
      return {
        labels: new Uint8Array(8),
        dims: [2, 2, 2],
        affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
        atlasOption: option,
        fovCoverage: option.id === 'arterial' ? arterialFov : schaeferFov
      };
    };
    const dispatched = [];
    app.executor = {
      running: false,
      runInverseWarpMask: async (settings) => {
        dispatched.push(settings.description);
      },
      cancel: () => {},
      terminateWorker: () => {}
    };

    const arterialQcPromise = app.projectAtlasToPatientSpace();
    await waitForMicrotaskCondition(() => dispatched.length === 1, 'arterial QC inverse warp must dispatch', 100);
    app.handleAtlasSelectionChange('schaefer400');
    const schaeferQcPromise = app.projectAtlasToPatientSpace();
    // Allow Schaefer's projectAtlasToMni160Grid() to finish and queue behind arterial in _inverseWarpQueue.
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(dispatched.length, 1, 'second QC request must wait in _inverseWarpQueue until first settles');

    // Deliver the first (arterial) worker reply + completion.
    app.handleStageData({ stage: 'atlas-patient', niftiData: arterialQcBytes.buffer.slice(0) });
    app.handleStepComplete('inverse-warp-mask');
    const firstResult = await arterialQcPromise;
    assert.equal(firstResult, null, 'stale arterial QC projection returns null after atlas switch');
    assert.equal(app.patientAtlasFile, null, 'stale arterial payload must not be mislabeled as Schaefer');
    assert.equal(app.patientAtlasFovCoverage, null, 'stale arterial FOV coverage must not attach to Schaefer');

    // Queue now dispatches Schaefer; deliver Schaefer's distinct worker reply + completion.
    await waitForMicrotaskCondition(() => dispatched.length === 2, 'queued Schaefer QC must dispatch next', 100);
    app.handleStageData({ stage: 'atlas-patient', niftiData: schaeferQcBytes.buffer.slice(0) });
    app.handleStepComplete('inverse-warp-mask');
    const secondResult = await schaeferQcPromise;
    assert.ok(secondResult, 'queued Schaefer QC projection succeeds');
    assert.equal(app.patientAtlasFile.name, 'lnm-schaefer400-atlas-patient.nii');
    assert.deepEqual(
      Array.from(new Uint8Array(await app.patientAtlasFile.arrayBuffer())),
      Array.from(schaeferQcBytes),
      'Schaefer patientAtlasFile must contain the Schaefer worker bytes, never the arterial bytes'
    );
    assert.equal(app.patientAtlasFovCoverage.unobservedVoxels, 0);

    // 9. showSubjectSpaceAtlas + handleAtlasSelectionChange + ensureViewerLayerLoaded:
    //    - arterial QC shows clipping warning in shared status bar and loads atlas-qc layer
    //    - switching to Schaefer removes stale atlas-qc layer AND clears the footer clipping warning
    //    - re-enabling atlasQc projects & loads Schaefer (never re-showing arterial)
    //    - switching atlas while a viewer load is in flight aborts before commit
    const statusUpdates = [];
    app.progress.setText = (text) => { statusUpdates.push(text); };
    const loadedStages = new Map();
    let skipPostLoadRemoveStage = null;
    let holdOverlayResolve = null;
    app.viewerController = {
      volumeFiles: [],
      getVolumeIndexForStage: (stage) => loadedStages.has(stage) ? loadedStages.get(stage).index : null,
      removeVolumeForStage: (stage) => {
        if (skipPostLoadRemoveStage === stage) {
          skipPostLoadRemoveStage = null;
          return true;
        }
        if (!loadedStages.has(stage)) return false;
        loadedStages.delete(stage);
        return true;
      },
      loadVolumeStack: async (entries) => {
        loadedStages.clear();
        app.viewerController.volumeFiles = [];
        entries.forEach((entry, idx) => {
          loadedStages.set(entry.stage, { index: idx, file: entry.file });
          app.viewerController.volumeFiles[idx] = entry.file;
        });
      },
      loadOverlay: async (file, _colormap, _opacity, opts = {}) => {
        if (holdOverlayResolve) {
          await new Promise(resolve => { holdOverlayResolve = resolve; });
          return;
        }
        const idx = Math.max(1, app.viewerController.volumeFiles.length);
        loadedStages.set(opts.stage, { index: idx, file });
        app.viewerController.volumeFiles[idx] = file;
        skipPostLoadRemoveStage = opts.stage;
      },
      setStageVisible: () => true
    };
    app.applyViewerLayerVisibility = () => {};
    app.nv = { volumes: [{ name: 't1' }] };

    app.handleAtlasSelectionChange('arterial');
    const arterialShowPromise = app.showSubjectSpaceAtlas();
    await waitForMicrotaskCondition(() => dispatched.length === 3, 'arterial showSubjectSpaceAtlas must dispatch', 100);
    app.handleStageData({ stage: 'atlas-patient', niftiData: arterialQcBytes.buffer.slice(0) });
    app.handleStepComplete('inverse-warp-mask');
    await arterialShowPromise;
    assert.equal(loadedStages.get('atlas-qc')?.file?.name, 'lnm-arterial-atlas-patient.nii');
    assert.match(
      statusUpdates.at(-1),
      /Atlas QC displayed: 110,497 labeled voxels clipped outside MNI160 FOV \(1 territory\)\./,
      'arterial QC overlay must surface FOV clipping in the shared status bar'
    );

    // Switching atlas immediately removes the stale arterial QC overlay and clears the footer clipping warning.
    app.handleAtlasSelectionChange('schaefer400');
    assert.equal(loadedStages.has('atlas-qc'), false, 'atlas switch must remove stale atlas-qc layer from viewer');
    assert.equal(statusUpdates.at(-1), 'Atlas set to Schaefer 400 parcels.', 'atlas switch must clear stale QC footer text');

    // Toggling atlasQc back on must project and load Schaefer rather than short-circuiting on a stale layer.
    const schaeferTogglePromise = app.ensureViewerLayerLoaded('atlasQc');
    await waitForMicrotaskCondition(() => dispatched.length === 4, 'toggling atlasQc after switch must project new atlas', 100);
    app.handleStageData({ stage: 'atlas-patient', niftiData: schaeferQcBytes.buffer.slice(0) });
    app.handleStepComplete('inverse-warp-mask');
    await schaeferTogglePromise;
    assert.equal(loadedStages.get('atlas-qc')?.file?.name, 'lnm-schaefer400-atlas-patient.nii');
    assert.equal(
      statusUpdates.at(-1),
      'Atlas alignment QC overlay displayed.',
      'unclipped atlas QC overlay must show clean QC status in the status bar'
    );

    // Switching atlases while an atlas-qc viewer overlay load is in flight must abort before commit.
    app.handleAtlasSelectionChange('arterial');
    const statusCountBeforeAbortedLoad = statusUpdates.length;
    holdOverlayResolve = () => {};
    const inFlightOverlay = app.ensureViewerLayerLoaded('atlasQc');
    await waitForMicrotaskCondition(() => dispatched.length === 5, 'in-flight overlay test must project arterial', 100);
    app.handleStageData({ stage: 'atlas-patient', niftiData: arterialQcBytes.buffer.slice(0) });
    app.handleStepComplete('inverse-warp-mask');
    await new Promise(resolve => setTimeout(resolve, 10));
    app.handleAtlasSelectionChange('schaefer400');
    const releaseOverlay = holdOverlayResolve;
    holdOverlayResolve = null;
    releaseOverlay();
    await assert.rejects(inFlightOverlay, { name: 'AbortError' }, 'atlas switch mid-viewer-load must abort before commit');
    assert.equal(loadedStages.has('atlas-qc'), false, 'viewer must remain free of stale arterial atlas-qc layer');
    assert.equal(statusUpdates.length, statusCountBeforeAbortedLoad, 'aborted arterial load must not write a stale QC footer status');

    // 10. Failed viewer loads (returning false) must NOT report QC displayed or write footer status.
    app.handleAtlasSelectionChange('arterial');
    let failNextLoad = true;
    const origLoadOverlay = app.viewerController.loadOverlay;
    const origLoadStack = app.viewerController.loadVolumeStack;
    app.viewerController = {
      ...app.viewerController,
      loadOverlay: async (...args) => {
        if (failNextLoad) return false;
        return origLoadOverlay(...args);
      },
      loadVolumeStack: async (...args) => {
        if (failNextLoad) return false;
        return origLoadStack(...args);
      },
      loadBaseVolume: async () => true
    };
    const statusBeforeFailedOverlay = statusUpdates.length;
    const failedToggle = app.ensureViewerLayerLoaded('atlasQc');
    await waitForMicrotaskCondition(() => dispatched.length === 6, 'failed-overlay test must project arterial', 100);
    app.handleStageData({ stage: 'atlas-patient', niftiData: arterialQcBytes.buffer.slice(0) });
    app.handleStepComplete('inverse-warp-mask');
    await assert.rejects(failedToggle, /Could not display atlas QC overlay in viewer/);
    assert.equal(statusUpdates.length, statusBeforeFailedOverlay, 'failed overlay load must not write QC status to footer');

    const statusBeforeFailedStack = statusUpdates.length;
    const failedShow = await app.showSubjectSpaceAtlas();
    assert.equal(failedShow, null, 'failed stack load must return null');
    assert.equal(app.viewerLayerVisibility.atlasQc, false, 'failed stack load must clear atlasQc visibility');
    assert.equal(statusUpdates.length, statusBeforeFailedStack, 'failed stack load must not write QC status to footer');

    // 11. Unchecking the atlasQc checkbox hides the layer and clears the footer message; re-checking restores it;
    //     unchecking while an in-flight load finishes does not publish "Atlas QC displayed".
    failNextLoad = false;
    const displayedForToggle = await app.showSubjectSpaceAtlas();
    assert.ok(displayedForToggle, 'arterial QC displays once viewer succeeds');
    assert.match(statusUpdates.at(-1), /Atlas QC displayed: 110,497 labeled voxels clipped/);
    const toggleListeners = {};
    const atlasToggleEl = {
      checked: true,
      disabled: false,
      addEventListener: (eventName, handler) => { toggleListeners[eventName] = handler; }
    };
    const prevGetEl = globalThis.document.getElementById;
    globalThis.document.getElementById = (id) => {
      if (id === 'layerToggleAtlasQc') return atlasToggleEl;
      if (id === 'resultsSection') return { classList: { add: () => {}, remove: () => {} } };
      return prevGetEl(id);
    };
    try {
      app.bindViewerLayerToggles();
      // Unchecking clears the arterial QC footer message.
      atlasToggleEl.checked = false;
      toggleListeners.change({ target: atlasToggleEl });
      assert.equal(statusUpdates.at(-1), 'Atlas alignment QC overlay hidden.', 'unchecking atlasQc must clear QC footer message');

      // Re-checking an already-loaded arterial layer restores the clipping warning.
      atlasToggleEl.checked = true;
      toggleListeners.change({ target: atlasToggleEl });
      await waitForMicrotaskCondition(
        () => /Atlas QC displayed: 110,497 labeled voxels clipped/.test(statusUpdates.at(-1) || ''),
        're-checking already-loaded arterial atlasQc must restore footer clipping status',
        100
      );

      // Unchecking while an in-flight atlasQc projection/load is pending must prevent publishing "Atlas QC displayed".
      app.handleAtlasSelectionChange('arterial');
      const statusCountBeforeHideRace = statusUpdates.length;
      atlasToggleEl.checked = true;
      toggleListeners.change({ target: atlasToggleEl });
      await waitForMicrotaskCondition(() => dispatched.length === 7, 'in-flight uncheck test must dispatch projection', 100);
      atlasToggleEl.checked = false;
      toggleListeners.change({ target: atlasToggleEl });
      app.handleStageData({ stage: 'atlas-patient', niftiData: arterialQcBytes.buffer.slice(0) });
      app.handleStepComplete('inverse-warp-mask');
      await new Promise(resolve => setTimeout(resolve, 15));
      assert.equal(
        statusUpdates.length,
        statusCountBeforeHideRace,
        'in-flight atlasQc load finishing after uncheck must not publish QC displayed to footer'
      );

      // 12. Replacing the viewer stack without atlas-qc (e.g. switching to Checkerboard QC) clears stale atlas QC footer status.
      const displayedForStackSwitch = await app.showSubjectSpaceAtlas();
      assert.ok(displayedForStackSwitch, 'arterial QC displays before switching QC view');
      assert.match(statusUpdates.at(-1), /Atlas QC displayed: 110,497 labeled voxels clipped/);
      await app.loadViewerVolumeStack([
        { file: app.structuralFile, stage: 'registration-checkerboard', visible: true }
      ]);
      assert.equal(
        statusUpdates.at(-1),
        'Viewer updated.',
        'switching to a non-atlas viewer stack must clear stale atlas QC footer status'
      );

      // 13. Active analysis keeps control of the footer: toggling atlasQc on/off during a run must not overwrite footer status.
      app._pipelineRunning = true;
      const statusCountDuringRun = statusUpdates.length;
      await app.showSubjectSpaceAtlas();
      atlasToggleEl.checked = false;
      toggleListeners.change({ target: atlasToggleEl });
      assert.equal(
        statusUpdates.length,
        statusCountDuringRun,
        'active analysis must keep control of the footer when atlasQc is shown or hidden'
      );
      app._pipelineRunning = false;

      // 14. clearResults() after displaying arterial QC with no active run must clear the arterial QC footer message.
      const displayedForClear = await app.showSubjectSpaceAtlas();
      assert.ok(displayedForClear, 'arterial QC displays before clearResults');
      assert.match(statusUpdates.at(-1), /Atlas QC displayed: 110,497 labeled voxels clipped/);
      app.clearResults({ full: false });
      assert.equal(statusUpdates.at(-1), 'Results cleared.', 'clearResults must clear stale QC footer text when idle');
    } finally {
      globalThis.document.getElementById = prevGetEl;
    }
  } finally {
    restoreDocument();
    globalThis.document.createElement = originalCreateElement;
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  }
}

// ---- Test: empty and non-overlapping uploaded/drawn masks are refused before prealign or reporting ----
{
  globalThis.nifti = niftiModule.default || niftiModule;
  const app = makeApp();
  const dims = [4, 4, 4];
  const t1Affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  const farAffine = [
    [1, 0, 0, 200],
    [0, 1, 0, 200],
    [0, 0, 1, 200],
    [0, 0, 0, 1]
  ];
  const flatAffine = (a) => [
    a[0][0], a[0][1], a[0][2], a[0][3],
    a[1][0], a[1][1], a[1][2], a[1][3],
    a[2][0], a[2][1], a[2][2], a[2][3]
  ];
  app.nativeStructuralInfo = { dims, affine: t1Affine, spacing: [1, 1, 1] };

  // 1. All-zero uploaded mask is rejected by resampleSeedMaskToNative.
  const emptyFile = makeNiftiFile('empty.nii', writeNifti1(new Uint8Array(64), {
    dims,
    spacing: [1, 1, 1],
    affine: flatAffine(t1Affine),
    description: 'empty mask'
  }));
  await assert.rejects(
    () => app.resampleSeedMaskToNative(emptyFile),
    /empty\.nii.*has no voxels on this image/i
  );

  // 2. Non-empty mask shifted out of world-space overlap with T1 is rejected.
  const farData = new Uint8Array(64);
  farData[2 + 1 * 4 + 1 * 16] = 1;
  const farFile = makeNiftiFile('far.nii', writeNifti1(farData, {
    dims,
    spacing: [1, 1, 1],
    affine: flatAffine(farAffine),
    description: 'far mask'
  }));
  await assert.rejects(
    () => app.resampleSeedMaskToNative(farFile),
    /far\.nii.*does not overlap/i
  );

  // 3. Confirming an empty drawing refuses before starting prealign.
  let prealignCalled = false;
  app.prealignToMni160 = async () => { prealignCalled = true; };
  app.maskDrawingController = {
    hasDrawing: true,
    copyNativeDrawingBitmap: () => new Uint8Array(64),
    close: () => {}
  };
  await assert.rejects(
    () => app.confirmLesionDrawing({ resumePipeline: true }),
    /has no voxels on this image/i
  );
  assert.equal(prealignCalled, false, 'confirming an empty drawing must not start prealign/registration');

  // 4. Threshold warning from an uploaded probability mask keeps the original filename and survives clearDerivedResults({ preserveMaskWarning: true }).
  const probData = new Float32Array(64);
  probData[10] = 0.25;
  probData[11] = 0.85;
  const probFile = makeNiftiFile('prob_seed.nii', writeNifti1(probData, {
    dims,
    spacing: [1, 1, 1],
    affine: flatAffine(t1Affine),
    description: 'prob mask'
  }));
  await app.resampleSeedMaskToNative(probFile);
  assert.match(app.lesionMaskWarning || '', /prob_seed\.nii:.*thresholded at >= 0\.5/i);
  app.clearDerivedResults({ preserveMaskWarning: true });
  assert.match(app.lesionMaskWarning || '', /prob_seed\.nii:.*thresholded at >= 0\.5/i);
  app.clearDerivedResults();
  assert.equal(app.lesionMaskWarning, null);
}
