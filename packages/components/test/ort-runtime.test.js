import assert from 'node:assert/strict';
import test from 'node:test';
import {
  configureOrtWasm,
  createOrtSession,
  createOrtWorkerRuntime,
  isSoftwareWebGpuAdapter,
  probeWebGpuAdapter,
  selectOrtExecutionProvider,
} from '../src/worker/ortRuntime.js';

function makeFakeOrt({ failCreateOn = null, failRunOn = null } = {}) {
  const created = [];
  const released = [];
  return {
    created,
    released,
    env: { wasm: {}, versions: { web: '1.29.0' } },
    Tensor: class FakeTensor {
      constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
      }
      dispose() {}
    },
    InferenceSession: {
      async create(bytes, options) {
        const provider = options.executionProviders[0];
        created.push({ bytesLength: bytes.byteLength, options });
        if (failCreateOn === provider) {
          throw new Error(`${provider} create failed`);
        }
        return {
          provider,
          inputNames: ['input'],
          outputNames: ['output'],
          async run(feeds) {
            if (failRunOn === provider) throw new Error(`${provider} run failed`);
            return { output: { data: Float32Array.of(feeds.input?.data?.[0] ?? 42), provider } };
          },
          async release() {
            released.push(provider);
          },
        };
      },
    },
  };
}

test('configureOrtWasm probes nested workers, applies thread cap and reserve, and falls back to 1 thread on probe failure', async () => {
  const ort = makeFakeOrt();
  const logs = [];
  const probeCalls = [];

  const supported = await configureOrtWasm(ort, {
    wasmPaths: { wasm: '/a.wasm', mjs: '/a.mjs' },
    logLevel: 'error',
    maxThreads: 8,
    reserve: 1,
    crossOriginIsolated: true,
    hardwareConcurrency: 12,
    probeUrl: 'https://example.test/app/wasm/nested-worker-probe.js',
    probe: async (options) => {
      probeCalls.push(options);
      return true;
    },
    onLog: (line) => logs.push(line),
  });
  assert.deepEqual(supported, { threads: 8, nestedWorkers: true });
  assert.equal(ort.env.wasm.numThreads, 8);
  assert.deepEqual(ort.env.wasm.wasmPaths, { wasm: '/a.wasm', mjs: '/a.mjs' });
  assert.equal(ort.env.logLevel, 'error');
  assert.deepEqual(probeCalls, [{ url: 'https://example.test/app/wasm/nested-worker-probe.js' }]);
  assert.deepEqual(logs, []);

  // Embedded browser rejects nested module workers: numThreads drops to 1 and logs guidance.
  const blocked = await configureOrtWasm(ort, {
    maxThreads: 8,
    crossOriginIsolated: true,
    hardwareConcurrency: 8,
    probe: async () => false,
    onLog: (line) => logs.push(line),
  });
  assert.deepEqual(blocked, { threads: 1, nestedWorkers: false });
  assert.equal(ort.env.wasm.numThreads, 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Nested worker probe did not start/);

  // Non-isolated worker or maxThreads: 1 skips nested-worker probing completely.
  let extraProbes = 0;
  const nonIsolated = await configureOrtWasm(ort, {
    maxThreads: 8,
    crossOriginIsolated: false,
    hardwareConcurrency: 8,
    probe: async () => { extraProbes += 1; return true; },
  });
  assert.deepEqual(nonIsolated, { threads: 1, nestedWorkers: null });
  const cappedToOne = await configureOrtWasm(ort, {
    maxThreads: 1,
    crossOriginIsolated: true,
    hardwareConcurrency: 8,
    probe: async () => { extraProbes += 1; return true; },
  });
  assert.deepEqual(cappedToOne, { threads: 1, nestedWorkers: null });
  assert.equal(extraProbes, 0);
});

test('probeWebGpuAdapter rejects missing, failing, software/fallback, and undersized adapters', async () => {
  assert.equal((await probeWebGpuAdapter({ gpu: undefined })).available, false);
  assert.equal((await probeWebGpuAdapter({ gpu: { requestAdapter: async () => null } })).available, false);
  const errored = await probeWebGpuAdapter({
    gpu: { requestAdapter: async () => { throw new Error('GPU blocked'); } },
  });
  assert.equal(errored.available, false);
  assert.equal(errored.reason, 'GPU blocked');

  const swiftShader = { info: { vendor: 'Google', description: 'SwiftShader Device' } };
  assert.equal(isSoftwareWebGpuAdapter(swiftShader), true);
  const softwareProbe = await probeWebGpuAdapter({ gpu: { requestAdapter: async () => swiftShader } });
  assert.equal(softwareProbe.available, false);
  assert.equal(softwareProbe.software, true);

  const fallbackFlag = { info: { isFallbackAdapter: true, vendor: 'generic' } };
  assert.equal(isSoftwareWebGpuAdapter(fallbackFlag), true);
  assert.equal((await probeWebGpuAdapter({ gpu: { requestAdapter: async () => fallbackFlag } })).available, false);

  const smallLimits = {
    info: { vendor: 'apple', architecture: 'metal-3', isFallbackAdapter: false },
    limits: { maxStorageBufferBindingSize: 128 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024 },
  };
  const tooSmallStorage = await probeWebGpuAdapter({
    gpu: { requestAdapter: async () => smallLimits },
    minStorageBufferBindingSize: 512 * 1024 * 1024,
  });
  assert.equal(tooSmallStorage.available, false);
  assert.match(tooSmallStorage.reason, /maxStorageBufferBindingSize/);

  const tooSmallBuffer = await probeWebGpuAdapter({
    gpu: { requestAdapter: async () => smallLimits },
    minBufferSize: 512 * 1024 * 1024,
  });
  assert.equal(tooSmallBuffer.available, false);
  assert.match(tooSmallBuffer.reason, /maxBufferSize/);

  const ok = await probeWebGpuAdapter({
    gpu: { requestAdapter: async () => smallLimits },
    minStorageBufferBindingSize: 128 * 1024 * 1024,
    minBufferSize: 256 * 1024 * 1024,
  });
  assert.equal(ok.available, true);
  assert.equal(ok.adapter, smallLimits);
});

test('selectOrtExecutionProvider honours wasm, auto probing, and explicit webgpu', async () => {
  const logs = [];
  const wasm = await selectOrtExecutionProvider({ requested: 'wasm', onLog: (line) => logs.push(line) });
  assert.deepEqual(wasm, { backend: 'wasm', executionProviders: ['wasm'], probe: null });
  assert.deepEqual(logs, []);

  const fallback = await selectOrtExecutionProvider({
    requested: 'auto',
    gpu: { requestAdapter: async () => ({ info: { isFallbackAdapter: true, description: 'llvmpipe' } }) },
    onLog: (line) => logs.push(line),
  });
  assert.equal(fallback.backend, 'wasm');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /software adapter/);

  const explicit = await selectOrtExecutionProvider({ requested: 'webgpu', gpu: undefined });
  assert.equal(explicit.backend, 'webgpu');

  const explicitProbed = await selectOrtExecutionProvider({
    requested: 'webgpu',
    probeExplicitWebGpu: true,
    gpu: undefined,
  });
  assert.equal(explicitProbed.backend, 'wasm');
});

test('createOrtSession falls back from WebGPU to WASM unless aborted or disabled', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const ort = makeFakeOrt({ failCreateOn: 'webgpu' });
  const fallbacks = [];
  const created = await createOrtSession(ort, bytes, {
    backend: 'webgpu',
    onFallback: (error, phase) => fallbacks.push([error.message, phase]),
  });
  assert.equal(created.backend, 'wasm');
  assert.deepEqual(fallbacks, [['webgpu create failed', 'create']]);

  const strictOrt = makeFakeOrt({ failCreateOn: 'webgpu' });
  await assert.rejects(
    createOrtSession(strictOrt, bytes, { backend: 'webgpu', fallbackToWasm: false }),
    /webgpu create failed/,
  );

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    createOrtSession(strictOrt, bytes, { backend: 'wasm', signal: controller.signal }),
    { name: 'AbortError' },
  );
});

test('createOrtWorkerRuntime memoizes nested-worker probing, falls back on create/run errors, and caches sticky fallback', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const hardwareGpu = {
    requestAdapter: async () => ({
      info: { vendor: 'nvidia', isFallbackAdapter: false },
      limits: { maxStorageBufferBindingSize: 1024 * 1024 * 1024 },
    }),
  };

  let probeCount = 0;
  const ort = makeFakeOrt({ failRunOn: 'webgpu' });
  const logs = [];
  const runtime = createOrtWorkerRuntime(ort, {
    wasmPaths: { wasm: '/ort.wasm', mjs: '/ort.mjs' },
    maxThreads: 4,
    crossOriginIsolated: true,
    hardwareConcurrency: 12,
    gpu: hardwareGpu,
    probe: async () => {
      probeCount += 1;
      return true;
    },
    onLog: (line) => logs.push(line),
  });

  // No probing occurs at construction time (safe for module workers).
  assert.equal(probeCount, 0);

  // withSession tries WebGPU, releases the failed GPU session, retries on WASM, and records sticky fallback.
  const first = await runtime.withSession(bytes, async (session) => {
    const out = await session.run({ input: new ort.Tensor('float32', Float32Array.of(9), [1]) });
    return out.output.provider;
  }, { backend: 'auto' });
  assert.equal(first.backend, 'wasm');
  assert.equal(first.result, 'wasm');
  assert.equal(first.threads, 4);
  assert.equal(probeCount, 1);
  assert.deepEqual(ort.released, ['webgpu', 'wasm']);
  assert.equal(runtime.webgpuFailed, true);
  assert.ok(logs.some((line) => /WebGPU failed/.test(line)));

  // Subsequent auto run uses sticky WASM without retrying WebGPU or re-probing nested workers.
  const second = await runtime.withSession(bytes, async (session) => session.provider, { backend: 'auto' });
  assert.equal(second.backend, 'wasm');
  assert.equal(second.result, 'wasm');
  assert.equal(probeCount, 1);
  assert.deepEqual(ort.created.map((c) => c.options.executionProviders[0]), ['webgpu', 'wasm', 'wasm']);
});

test('createOrtWorkerRuntime respects AbortSignal and shouldNotFallback during runWithFallback', async () => {
  const ort = makeFakeOrt();
  const hardwareGpu = {
    requestAdapter: async () => ({ info: { vendor: 'amd', isFallbackAdapter: false } }),
  };
  const runtime = createOrtWorkerRuntime(ort, {
    crossOriginIsolated: false,
    gpu: hardwareGpu,
  });

  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    runtime.runWithFallback('auto', async () => {
      calls += 1;
      controller.abort();
      throw new DOMException('Cancelled', 'AbortError');
    }, { signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.equal(calls, 1, 'aborted runs must never fall back to WASM');
  assert.equal(runtime.webgpuFailed, false);

  // Domain validation errors marked via shouldNotFallback must not retry on WASM.
  let domainCalls = 0;
  await assert.rejects(
    runtime.runWithFallback('auto', async () => {
      domainCalls += 1;
      throw Object.assign(new Error('Input image is empty'), { userFacing: true });
    }, { shouldNotFallback: (error) => Boolean(error?.userFacing) }),
    /Input image is empty/,
  );
  assert.equal(domainCalls, 1);
  assert.equal(runtime.webgpuFailed, false);
});

test('createOrtWorkerRuntime.createAdaptiveOrt falls back on session create and run failures', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const ort = makeFakeOrt({ failRunOn: 'webgpu' });
  const providers = [];
  const fallbacks = [];
  const runtime = createOrtWorkerRuntime(ort, {
    crossOriginIsolated: true,
    hardwareConcurrency: 4,
    maxThreads: 4,
    probe: async () => false,
  });

  const adaptive = runtime.createAdaptiveOrt({
    webgpuAvailable: true,
    onProviderSelected: (provider) => providers.push(provider),
    onFallback: (_error, phase) => fallbacks.push(phase),
  });
  const session = await adaptive.InferenceSession.create(bytes, { executionProviders: ['webgpu', 'wasm'] });
  assert.equal(ort.env.wasm.numThreads, 1, 'nested-worker failure forces 1 thread before session creation');
  const out = await session.run({ input: new adaptive.Tensor('float32', Float32Array.of(5), [1]) });
  assert.equal(out.output.provider, 'wasm');
  assert.deepEqual(fallbacks, ['run']);
  assert.deepEqual(providers, ['webgpu', 'wasm']);
  await session.release();
});

test('createOrtWorkerRuntime.loadModel forwards AbortSignal to fetchModel', async () => {
  const ort = makeFakeOrt();
  const runtime = createOrtWorkerRuntime(ort, { crossOriginIsolated: false });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runtime.loadModel({ url: '/model.onnx' }, {
      signal: controller.signal,
      fetch: async () => { throw new Error('must not fetch when aborted'); },
      cache: null,
    }),
    { name: 'AbortError' },
  );
});
