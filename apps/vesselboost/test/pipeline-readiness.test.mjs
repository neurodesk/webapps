import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createNiftiFromVolume, isGzipped } from '@neurodesk/webapp-components/file-io';
import { VIEWER_CONFIG } from '../web/js/app/config.js';
import { VesselBoostPipeline } from '../web/js/controllers/VesselBoostPipeline.js';
import {
  createAdaptiveOrt,
  isSoftwareWebGpuAdapter,
  probeHardwareWebGpu,
  selectExecutionProviders,
} from '../web/js/modules/execution-provider.js';
import {
  getEnabledSteps,
  getFailedOptionalStepBefore,
  getOptionalStepsBefore,
  prepareInputVolume,
} from '../web/js/modules/pipeline-steps.js';

function makeFakeWorkerHarness() {
  const sent = [];
  let workerInstance = null;
  const createWorker = () => {
    workerInstance = {
      onmessage: null,
      onerror: null,
      terminated: false,
      postMessage(message) {
        sent.push(message);
      },
      terminate() {
        this.terminated = true;
      },
    };
    return workerInstance;
  };
  const emit = (message) => {
    workerInstance?.onmessage?.({ data: message });
  };
  return { sent, createWorker, emit };
}

function makeTinyNifti() {
  const img = new Float32Array(8).fill(42);
  return createNiftiFromVolume({
    img,
    hdr: {
      dims: [3, 2, 2, 2, 1, 1, 1, 1],
      pixDims: [1, 1, 1, 1, 1, 1, 1, 1],
      affine: [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
    },
  });
}

test('step enablement unlocks Step 3 immediately after load only when WASM preprocessing is ready', () => {
  const beforeLoad = getEnabledSteps({
    hasInput: true,
    wasmAvailable: true,
    loadStatus: 'running',
    inferenceStatus: 'pending',
    isRunning: true,
  });
  assert.deepEqual([...beforeLoad.sections], []);
  assert.deepEqual([...beforeLoad.buttons], []);

  const missingWasm = getEnabledSteps({
    hasInput: true,
    wasmAvailable: false,
    loadStatus: 'complete',
    inferenceStatus: 'pending',
    isRunning: false,
  });
  assert.deepEqual([...missingWasm.sections], []);
  assert.deepEqual([...missingWasm.buttons], []);

  const ready = getEnabledSteps({
    hasInput: true,
    wasmAvailable: true,
    loadStatus: 'complete',
    inferenceStatus: 'pending',
    isRunning: false,
  });
  assert.deepEqual([...ready.sections], ['downsample', 'n4', 'denoise', 'inference']);
  assert.deepEqual([...ready.buttons], ['downsample', 'n4', 'denoise', 'inference']);
  assert.equal(ready.sections.has('bet'), false);

  const running = getEnabledSteps({
    hasInput: true,
    wasmAvailable: true,
    loadStatus: 'complete',
    inferenceStatus: 'pending',
    isRunning: true,
  });
  assert.deepEqual([...running.sections], ['downsample', 'n4', 'denoise', 'inference']);
  assert.deepEqual([...running.buttons], []);

  const postInference = getEnabledSteps({
    hasInput: true,
    wasmAvailable: true,
    loadStatus: 'complete',
    inferenceStatus: 'complete',
    isRunning: false,
  });
  assert.equal(postInference.sections.has('bet'), true);
  assert.equal(postInference.buttons.has('bet'), true);

  // A failed optional preprocessing step must block downstream steps until retried or explicitly skipped.
  const failedN4 = getEnabledSteps({
    hasInput: true,
    wasmAvailable: true,
    loadStatus: 'complete',
    inferenceStatus: 'pending',
    stepStatuses: { downsample: 'skipped', n4: 'failed', denoise: 'pending' },
    isRunning: false,
  });
  assert.deepEqual([...failedN4.sections], ['downsample', 'n4']);
  assert.deepEqual([...failedN4.buttons], ['downsample', 'n4']);
  assert.equal(getFailedOptionalStepBefore('inference', (step) => ({ n4: 'failed' }[step] || 'pending')), 'n4');
  assert.equal(getFailedOptionalStepBefore('denoise', (step) => ({ n4: 'failed' }[step] || 'pending')), 'n4');
  assert.equal(getFailedOptionalStepBefore('n4', (step) => ({ n4: 'failed' }[step] || 'pending')), null);

  assert.deepEqual(getOptionalStepsBefore('inference'), ['downsample', 'n4', 'denoise']);
  assert.deepEqual(getOptionalStepsBefore('denoise'), ['downsample', 'n4']);
  assert.deepEqual(getOptionalStepsBefore('n4'), ['downsample']);
  assert.deepEqual(getOptionalStepsBefore('downsample'), []);
  assert.deepEqual(getOptionalStepsBefore('bet'), []);
});

test('pipeline waits for worker load completion, avoids redundant downsample re-parses, and tracks execution provider', async () => {
  const { sent, createWorker, emit } = makeFakeWorkerHarness();
  const pipeline = new VesselBoostPipeline({
    createWorker,
    updateOutput: () => {},
    initTimeoutMs: 2000,
  });

  const initPromise = pipeline.initialize();
  assert.equal(sent.at(-1).type, 'init');
  emit({ type: 'initialized', wasmPreprocessingAvailable: true, webgpuAvailable: true });
  await initPromise;
  assert.equal(pipeline.wasmAvailable, true);
  assert.equal(pipeline.webgpuAvailable, true);

  const nifti = makeTinyNifti();
  let loadResolved = false;
  const loadDone = pipeline.waitForStep('load').then((step) => {
    loadResolved = true;
    return step;
  });
  await pipeline.loadVolume(nifti);
  await Promise.resolve();
  assert.equal(loadResolved, false, 'load waiter must not resolve before worker step-complete');
  emit({ type: 'step-complete', step: 'load' });
  assert.equal(await loadDone, 'load');
  assert.equal(loadResolved, true);

  // Skipping downsample when downsample has never run must not re-send inputData.
  await pipeline.skipDownsample();
  assert.equal(sent.at(-1).type, 'skip-downsample');
  assert.equal(sent.at(-1).data.inputData, undefined);
  emit({ type: 'step-complete', step: 'downsample' });

  // First downsample runs directly on worker state; second downsample sends uncompressed inputData.
  await pipeline.downsample(2);
  assert.equal(sent.at(-1).type, 'downsample');
  assert.equal(sent.at(-1).data.inputData, undefined);
  emit({ type: 'step-complete', step: 'downsample' });

  await pipeline.downsample(4);
  assert.equal(sent.at(-1).type, 'downsample-from-input');
  assert.ok(sent.at(-1).data.inputData instanceof ArrayBuffer);
  emit({ type: 'step-complete', step: 'downsample' });

  // Skipping after downsample ran sends inputData to restore original resolution.
  await pipeline.skipDownsample();
  assert.equal(sent.at(-1).type, 'skip-downsample');
  assert.ok(sent.at(-1).data.inputData instanceof ArrayBuffer);
  emit({ type: 'step-complete', step: 'downsample' });

  // Running N4 after load makes the worker non-pristine: a subsequent downsample must use
  // downsample-from-input so the worker resets N4/downstream buffers from the raw input.
  await pipeline.loadVolume(makeTinyNifti());
  emit({ type: 'step-complete', step: 'load' });
  await pipeline.skipDownsample();
  emit({ type: 'step-complete', step: 'downsample' });
  await pipeline.runN4();
  emit({ type: 'step-complete', step: 'n4' });
  await pipeline.downsample(2);
  assert.equal(sent.at(-1).type, 'downsample-from-input');
  assert.ok(sent.at(-1).data.inputData instanceof ArrayBuffer);
  emit({ type: 'step-complete', step: 'downsample' });

  // Running N4 and failing marks N4 failed (never left 'running') and skipping it recovers cleanly.
  await pipeline.runN4();
  assert.equal(pipeline.getStepStatus('n4'), 'running');
  emit({ type: 'error', message: 'N4 diverged' });
  assert.equal(pipeline.getStepStatus('n4'), 'failed');
  assert.equal(
    getFailedOptionalStepBefore('inference', (step) => pipeline.getStepStatus(step)),
    'n4'
  );
  await pipeline.skipN4();
  emit({ type: 'step-complete', step: 'n4' });
  assert.equal(pipeline.getStepStatus('n4'), 'skipped');
  assert.equal(
    getFailedOptionalStepBefore('inference', (step) => pipeline.getStepStatus(step)),
    null
  );

  // Per-step execution provider: a later BET session must not overwrite segmentation's provider.
  await pipeline.runInference({ overlap: 0, threshold: 0.1, minComponentSize: 10, modelName: 'manual' });
  emit({ type: 'execution-provider', provider: 'webgpu' });
  emit({ type: 'step-complete', step: 'inference' });
  assert.equal(pipeline.getExecutionProvider('inference'), 'webgpu');
  assert.equal(pipeline.executionProvider, 'webgpu');
  await pipeline.runBET(0.5, 'synthstrip', './models');
  emit({ type: 'execution-provider', provider: 'wasm' });
  emit({ type: 'step-complete', step: 'bet' });
  assert.equal(pipeline.getExecutionProvider('bet'), 'wasm');
  assert.equal(pipeline.getExecutionProvider('inference'), 'webgpu');
  assert.equal(pipeline.executionProvider, 'webgpu');

  const failingLoad = pipeline.waitForStep('load');
  await pipeline.loadVolume(makeTinyNifti());
  emit({ type: 'error', message: 'Corrupt NIfTI header' });
  await assert.rejects(failingLoad, (error) => {
    assert.match(error.message, /Corrupt NIfTI header/);
    assert.equal(error.reportedByWorker, true);
    return true;
  });
});

test('prepareInputVolume decompresses .nii.gz once and passes uncompressed bytes to viewer and worker', async () => {
  const rawNifti = makeTinyNifti();
  const gzBytes = gzipSync(Buffer.from(rawNifti));
  const gzFile = new File([gzBytes], 'lausanne_tof.nii.gz', { type: 'application/gzip' });

  let decodeCalls = 0;
  const prepared = await prepareInputVolume(gzFile, {
    decode: async (buffer) => {
      decodeCalls += 1;
      assert.equal(isGzipped(buffer), true);
      return rawNifti.slice(0);
    },
  });

  assert.equal(decodeCalls, 1);
  assert.equal(prepared.compressed, true);
  assert.equal(isGzipped(prepared.inputData), false);
  assert.equal(prepared.viewerFile.name, 'lausanne_tof.nii');
  const viewerBytes = new Uint8Array(await prepared.viewerFile.arrayBuffer());
  assert.deepEqual(viewerBytes, new Uint8Array(prepared.inputData));

  const plainFile = new File([rawNifti], 'lausanne_tof.nii', { type: 'application/octet-stream' });
  const plainPrepared = await prepareInputVolume(plainFile, {
    decode: async () => {
      decodeCalls += 1;
      throw new Error('should not decode uncompressed NIfTI');
    },
  });
  assert.equal(decodeCalls, 1);
  assert.equal(plainPrepared.compressed, false);
  assert.equal(plainPrepared.viewerFile, plainFile);
});

test('WebGPU probe rejects missing, null, throwing, and software adapters while accepting hardware adapters', async () => {
  assert.equal((await probeHardwareWebGpu(undefined)).available, false);
  assert.equal((await probeHardwareWebGpu({ requestAdapter: async () => null })).available, false);
  assert.equal((await probeHardwareWebGpu({
    requestAdapter: async () => { throw new Error('adapter blocked'); },
  })).available, false);

  const swiftShader = { info: { vendor: 'Google Inc.', description: 'SwiftShader Device' } };
  assert.equal(isSoftwareWebGpuAdapter(swiftShader), true);
  assert.equal((await probeHardwareWebGpu({ requestAdapter: async () => swiftShader })).available, false);

  const fallbackFlag = { isFallbackAdapter: true, info: { vendor: 'generic' } };
  assert.equal((await probeHardwareWebGpu({ requestAdapter: async () => fallbackFlag })).available, false);

  let requestedOptions = null;
  const hardwareAdapter = { info: { vendor: 'apple', architecture: 'metal-3', isFallbackAdapter: false } };
  const ok = await probeHardwareWebGpu({
    requestAdapter: async (options) => {
      requestedOptions = options;
      return hardwareAdapter;
    },
  });
  assert.equal(ok.available, true);
  assert.deepEqual(requestedOptions, { powerPreference: 'high-performance' });

  assert.deepEqual(selectExecutionProviders(['webgpu', 'wasm'], true), ['webgpu', 'wasm']);
  assert.deepEqual(selectExecutionProviders(['webgpu', 'wasm'], false), ['wasm']);
});

test('createAdaptiveOrt prefers WebGPU when available and falls back to WASM on create or run failure', async () => {
  const bytes = new Uint8Array([1, 2, 3]);

  // 1. Hardware WebGPU succeeds.
  {
    const createCalls = [];
    const providers = [];
    const fakeOrt = {
      Tensor: class {},
      InferenceSession: {
        async create(_bytes, options) {
          createCalls.push(options.executionProviders);
          return {
            inputNames: ['x'],
            outputNames: ['y'],
            async run() { return { y: { data: new Float32Array([1]) } }; },
            async release() {},
          };
        },
      },
    };
    const adaptive = createAdaptiveOrt(fakeOrt, {
      webgpuAvailable: true,
      onProviderSelected: (provider) => providers.push(provider),
    });
    const session = await adaptive.InferenceSession.create(bytes, { executionProviders: ['webgpu', 'wasm'] });
    assert.deepEqual(createCalls, [['webgpu', 'wasm']]);
    assert.deepEqual(providers, ['webgpu']);
    await session.release();
  }

  // 2. WebGPU fails during session.create -> retries cleanly with WASM.
  {
    const createCalls = [];
    const fallbacks = [];
    const providers = [];
    const fakeOrt = {
      Tensor: class {},
      InferenceSession: {
        async create(_bytes, options) {
          createCalls.push(options.executionProviders);
          if (options.executionProviders.includes('webgpu')) {
            throw new Error('ConvTranspose3D unsupported on WebGPU');
          }
          return {
            inputNames: ['x'],
            outputNames: ['y'],
            async run() { return { y: { data: new Float32Array([2]) } }; },
            async release() {},
          };
        },
      },
    };
    const adaptive = createAdaptiveOrt(fakeOrt, {
      webgpuAvailable: true,
      onProviderSelected: (provider) => providers.push(provider),
      onFallback: (_error, phase) => fallbacks.push(phase),
    });
    const session = await adaptive.InferenceSession.create(bytes, { executionProviders: ['webgpu', 'wasm'] });
    assert.deepEqual(createCalls, [['webgpu', 'wasm'], ['wasm']]);
    assert.deepEqual(fallbacks, ['create']);
    assert.deepEqual(providers, ['wasm']);
    const out = await session.run({ x: {} });
    assert.equal(out.y.data[0], 2);
    await session.release();
  }

  // 3. WebGPU fails during session.run -> releases WebGPU session, recreates on WASM, returns output.
  {
    const createCalls = [];
    const fallbacks = [];
    const providers = [];
    let webgpuReleased = false;
    const fakeOrt = {
      Tensor: class {},
      InferenceSession: {
        async create(_bytes, options) {
          createCalls.push(options.executionProviders);
          const isGpu = options.executionProviders.includes('webgpu');
          return {
            inputNames: ['x'],
            outputNames: ['y'],
            async run() {
              if (isGpu) throw new Error('GPU shader compilation failed');
              return { y: { data: new Float32Array([7]) } };
            },
            async release() {
              if (isGpu) webgpuReleased = true;
            },
          };
        },
      },
    };
    const adaptive = createAdaptiveOrt(fakeOrt, {
      webgpuAvailable: true,
      onProviderSelected: (provider) => providers.push(provider),
      onFallback: (_error, phase) => fallbacks.push(phase),
    });
    const session = await adaptive.InferenceSession.create(bytes, { executionProviders: ['webgpu', 'wasm'] });
    const out = await session.run({ x: {} });
    assert.equal(out.y.data[0], 7);
    assert.equal(webgpuReleased, true);
    assert.deepEqual(createCalls, [['webgpu', 'wasm'], ['wasm']]);
    assert.deepEqual(fallbacks, ['run']);
    assert.deepEqual(providers, ['webgpu', 'wasm']);
    await session.release();
  }
});

test('post-inference BET setting changes and BET Run -> Apply preserve segmentation and keep BET enabled', async () => {
  const { sent, createWorker, emit } = makeFakeWorkerHarness();
  const pipeline = new VesselBoostPipeline({
    createWorker,
    updateOutput: () => {},
    initTimeoutMs: 2000,
  });

  const initPromise = pipeline.initialize();
  emit({ type: 'initialized', wasmPreprocessingAvailable: true, webgpuAvailable: false });
  await initPromise;

  const nifti = makeTinyNifti();
  await pipeline.loadVolume(nifti);
  emit({ type: 'step-complete', step: 'load' });

  await pipeline.runInference({ overlap: 0, threshold: 0.1, minComponentSize: 10, modelName: 'manual' });
  emit({ type: 'stageData', stage: 'segmentation', niftiData: makeTinyNifti(), description: 'Vessel segmentation' });
  emit({ type: 'step-complete', step: 'inference' });
  emit({ type: 'complete' });

  const checkStepEnablement = () => getEnabledSteps({
    hasInput: true,
    wasmAvailable: pipeline.wasmAvailable,
    loadStatus: pipeline.getStepStatus('load'),
    inferenceStatus: pipeline.getStepStatus('inference'),
    stepStatuses: {
      downsample: pipeline.getStepStatus('downsample'),
      n4: pipeline.getStepStatus('n4'),
      denoise: pipeline.getStepStatus('denoise'),
    },
    isRunning: pipeline.isRunning(),
  });

  assert.equal(pipeline.getStepStatus('inference'), 'complete');
  assert.ok(pipeline.getResult('segmentation')?.file);
  assert.equal(checkStepEnablement().sections.has('bet'), true);
  assert.equal(checkStepEnablement().buttons.has('bet'), true);

  // Changing BET settings before running BET must not invalidate segmentation or disable BET.
  const preRunInvalidated = pipeline.invalidateFromStep('bet', { includeSelf: true });
  assert.deepEqual(preRunInvalidated.nodes, ['bet']);
  assert.deepEqual(preRunInvalidated.stages, []);
  assert.equal(pipeline.getStepStatus('inference'), 'complete');
  assert.ok(pipeline.getResult('segmentation')?.file);
  assert.equal(checkStepEnablement().sections.has('bet'), true);
  assert.equal(checkStepEnablement().buttons.has('bet'), true);

  // Running BET must keep segmentation intact and leave BET enabled when complete so Apply works.
  await pipeline.runBET(0.5, 'bet', './models');
  assert.equal(sent.at(-1).type, 'run-bet');
  assert.equal(pipeline.getStepStatus('inference'), 'complete');
  assert.ok(pipeline.getResult('segmentation')?.file);
  assert.equal(checkStepEnablement().sections.has('bet'), true);
  assert.equal(checkStepEnablement().buttons.has('bet'), false);

  emit({ type: 'stageData', stage: 'bet', niftiData: makeTinyNifti(), description: 'Brain extraction (BET)' });
  emit({ type: 'brain-mask-overlay', niftiData: makeTinyNifti() });
  emit({ type: 'step-complete', step: 'bet' });

  assert.equal(pipeline.getStepStatus('bet'), 'complete');
  assert.equal(pipeline.getStepStatus('inference'), 'complete');
  assert.ok(pipeline.getResult('segmentation')?.file);
  assert.ok(pipeline.getResult('bet')?.file);
  assert.ok(pipeline.getResult('brainmask')?.file);
  assert.equal(checkStepEnablement().sections.has('bet'), true);
  assert.equal(checkStepEnablement().buttons.has('bet'), true);

  // Applying the brain mask updates segmentation and keeps BET controls enabled.
  await pipeline.applyBrainMask();
  assert.equal(sent.at(-1).type, 'apply-brain-mask');
  const maskedSeg = makeTinyNifti();
  emit({ type: 'stageData', stage: 'segmentation', niftiData: maskedSeg, description: 'Vessel segmentation' });
  emit({ type: 'step-complete', step: 'apply-brain-mask' });

  assert.equal(pipeline.getStepStatus('inference'), 'complete');
  assert.ok(pipeline.getResult('segmentation')?.file);
  assert.equal(checkStepEnablement().sections.has('bet'), true);
  assert.equal(checkStepEnablement().buttons.has('bet'), true);

  // Changing BET settings after BET ran invalidates only BET/brainmask, preserving segmentation and BET enablement.
  const postRunInvalidated = pipeline.invalidateFromStep('bet', { includeSelf: true });
  assert.deepEqual(postRunInvalidated.nodes, ['bet']);
  assert.deepEqual(postRunInvalidated.stages.sort(), ['bet', 'brainmask']);
  assert.equal(pipeline.getResult('bet'), null);
  assert.equal(pipeline.getResult('brainmask'), null);
  assert.equal(pipeline.brainMaskOverlayFile, null);
  assert.equal(pipeline.getStepStatus('inference'), 'complete');
  assert.ok(pipeline.getResult('segmentation')?.file);
  assert.equal(checkStepEnablement().sections.has('bet'), true);
  assert.equal(checkStepEnablement().buttons.has('bet'), true);

  // Upstream inference changes still invalidate both segmentation and downstream BET.
  const inferenceInvalidated = pipeline.invalidateFromStep('inference', { includeSelf: true });
  assert.deepEqual(inferenceInvalidated.nodes.sort(), ['bet', 'inference']);
  assert.equal(pipeline.getStepStatus('inference'), 'pending');
  assert.equal(pipeline.getResult('segmentation'), null);
  assert.equal(checkStepEnablement().sections.has('bet'), false);
});

test('index.html has balanced main/section tags and VIEWER_CONFIG avoids deprecated textHeight', async () => {
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  const openMains = (html.match(/<main\b/g) || []).length;
  const closeMains = (html.match(/<\/main>/g) || []).length;
  const openSections = (html.match(/<section\b/g) || []).length;
  const closeSections = (html.match(/<\/section>/g) || []).length;
  assert.equal(openMains, closeMains);
  assert.equal(openSections, closeSections);
  assert.doesNotMatch(html, /<body>\s*<\/main>\s*<\/section>/);
  assert.equal('textHeight' in VIEWER_CONFIG, false);
  assert.ok(VIEWER_CONFIG.fontMinPx > 0);
  assert.ok(VIEWER_CONFIG.fontSizeScaling > 0);
});

test('VesselBoostPipeline prefixes stage and brain mask downloads with the source file stem', async () => {
  const { createWorker, emit } = makeFakeWorkerHarness();
  const pipeline = new VesselBoostPipeline({
    createWorker,
    updateOutput: () => {},
    initTimeoutMs: 2000,
  });
  const initPromise = pipeline.initialize();
  emit({ type: 'initialized', wasmPreprocessingAvailable: true, webgpuAvailable: false });
  await initPromise;

  const nifti = makeTinyNifti();
  pipeline.setSourceFile(new File([nifti], 'chris_MRA.nii.gz'), nifti);
  emit({ type: 'stageData', stage: 'segmentation', niftiData: makeTinyNifti(), description: 'Vessel segmentation' });
  emit({ type: 'brain-mask-overlay', niftiData: makeTinyNifti() });
  assert.equal(pipeline.getResult('segmentation').file.name, 'chris_MRA_segmentation.nii');
  assert.equal(pipeline.getResult('brainmask').file.name, 'chris_MRA_brain-mask.nii');

  pipeline.setSourceFile(new File([nifti], 'ds003949_crop_f32.nii.gz'), nifti);
  emit({ type: 'stageData', stage: 'segmentation', niftiData: makeTinyNifti(), description: 'Vessel segmentation' });
  assert.equal(pipeline.getResult('segmentation').file.name, 'ds003949_crop_f32_segmentation.nii');

  // Non-ASCII patient names keep their Unicode letters instead of collapsing to plain segmentation.nii.
  pipeline.setSourceFile(new File([nifti], '患者一.nii.gz'), nifti);
  emit({ type: 'stageData', stage: 'segmentation', niftiData: makeTinyNifti(), description: 'Vessel segmentation' });
  assert.equal(pipeline.getResult('segmentation').file.name, '患者一_segmentation.nii');
});
