// Shared ONNX Runtime Web worker initialization and execution-provider selection.
//
// Centralizes three invariants every browser ONNX worker needs:
//   1. Always probe nested module workers with `resolveWasmThreads()` before enabling
//      multi-threaded WASM, preventing indefinite hangs in embedded browsers that reject
//      nested workers. Probing happens lazily inside message handlers (never top-level await)
//      so Chromium does not drop messages posted during worker boot.
//   2. Probe WebGPU adapters defensively, rejecting software/fallback adapters (SwiftShader,
//      llvmpipe, WARP, etc.) and adapters below required buffer limits.
//   3. Fall back cleanly from WebGPU to WASM on session creation or inference failure without
//      swallowing AbortErrors or caller-classified non-fallback errors.
import { fetchModel } from './fetchModel.js';
import { resolveWasmThreads } from './runtime.js';

const SOFTWARE_ADAPTER_RE =
  /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|microsoft basic|\bwarp\b|\bcpu\b/i;

function isAbortError(error, signal) {
  return Boolean(signal?.aborted || error?.name === 'AbortError');
}

function formatMib(bytes) {
  return `${Math.round(bytes / (1024 * 1024))} MiB`;
}

/**
 * Returns true when `adapter` is a software/fallback WebGPU renderer whose compute shaders
 * run on the CPU and are typically far slower than threaded WASM.
 */
export function isSoftwareWebGpuAdapter(adapter) {
  if (!adapter) return false;
  const info = adapter.info || {};
  if (adapter.isFallbackAdapter || info.isFallbackAdapter) return true;
  return [info.vendor, info.architecture, info.device, info.description].some(
    (field) => typeof field === 'string' && SOFTWARE_ADAPTER_RE.test(field),
  );
}

/**
 * Probes `navigator.gpu.requestAdapter()` and rejects missing, software/fallback, or
 * undersized adapters. Never throws.
 */
export async function probeWebGpuAdapter({
  gpu = globalThis.navigator?.gpu,
  powerPreference = 'high-performance',
  minStorageBufferBindingSize = 0,
  minBufferSize = 0,
  allowSoftware = false,
} = {}) {
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    return { available: false, adapter: null, software: false, reason: 'WebGPU API unavailable' };
  }
  let adapter;
  try {
    adapter = await gpu.requestAdapter(powerPreference ? { powerPreference } : undefined);
  } catch (error) {
    return {
      available: false,
      adapter: null,
      software: false,
      reason: error?.message || 'WebGPU adapter probe failed',
    };
  }
  if (!adapter) {
    return { available: false, adapter: null, software: false, reason: 'No WebGPU adapter available' };
  }
  if (!allowSoftware && isSoftwareWebGpuAdapter(adapter)) {
    const info = adapter.info || {};
    const label = info.description || info.vendor || 'fallback';
    return {
      available: false,
      adapter,
      software: true,
      reason: `WebGPU offers only a software adapter (${label})`,
    };
  }
  if (minStorageBufferBindingSize > 0) {
    const maxStorage = adapter.limits?.maxStorageBufferBindingSize ?? 0;
    if (maxStorage < minStorageBufferBindingSize) {
      return {
        available: false,
        adapter,
        software: false,
        reason: `WebGPU maxStorageBufferBindingSize (${formatMib(maxStorage)}) is below ${formatMib(minStorageBufferBindingSize)}`,
      };
    }
  }
  if (minBufferSize > 0) {
    const maxBuffer = adapter.limits?.maxBufferSize ?? 0;
    if (maxBuffer < minBufferSize) {
      return {
        available: false,
        adapter,
        software: false,
        reason: `WebGPU maxBufferSize (${formatMib(maxBuffer)}) is below ${formatMib(minBufferSize)}`,
      };
    }
  }
  return { available: true, adapter, software: false, reason: null };
}

/**
 * Resolves the execution provider order for a requested backend ('auto' | 'webgpu' | 'wasm').
 */
export async function selectOrtExecutionProvider({
  requested = 'auto',
  gpu,
  powerPreference,
  minStorageBufferBindingSize = 0,
  minBufferSize = 0,
  allowSoftware = false,
  probeExplicitWebGpu = false,
  onLog,
} = {}) {
  if (requested === 'wasm') {
    return { backend: 'wasm', executionProviders: ['wasm'], probe: null };
  }
  if (requested === 'webgpu' && !probeExplicitWebGpu) {
    return { backend: 'webgpu', executionProviders: ['webgpu'], probe: null };
  }
  const probe = await probeWebGpuAdapter({
    gpu,
    powerPreference,
    minStorageBufferBindingSize,
    minBufferSize,
    allowSoftware,
  });
  if (probe.available) {
    return { backend: 'webgpu', executionProviders: ['webgpu'], probe };
  }
  onLog?.(`${probe.reason}; running on WebAssembly CPU`);
  return { backend: 'wasm', executionProviders: ['wasm'], probe };
}

/**
 * Configures ONNX Runtime Web's WASM environment (`wasmPaths`, `wasmBinary`, `logLevel`,
 * and `numThreads`). Always resolves threads through `resolveWasmThreads()` so embedded
 * browsers that reject nested module workers fall back cleanly to 1 thread instead of hanging.
 */
export async function configureOrtWasm(ort, {
  wasmPaths,
  wasmBinary,
  logLevel,
  maxThreads = 8,
  reserve = 0,
  probeUrl,
  probeTimeoutMs,
  crossOriginIsolated,
  hardwareConcurrency,
  probe,
  signal,
  onLog,
} = {}) {
  if (!ort?.env?.wasm) throw new TypeError('configureOrtWasm requires an ONNX Runtime Web module');
  signal?.throwIfAborted();
  if (wasmPaths !== undefined) ort.env.wasm.wasmPaths = wasmPaths;
  if (wasmBinary !== undefined) ort.env.wasm.wasmBinary = wasmBinary;
  if (logLevel !== undefined) ort.env.logLevel = logLevel;
  const environment = {};
  if (maxThreads !== null && maxThreads !== undefined) environment.maxThreads = maxThreads;
  if (reserve) environment.reserve = reserve;
  if (probeUrl !== undefined) environment.probeUrl = probeUrl;
  if (probeTimeoutMs !== undefined) environment.probeTimeoutMs = probeTimeoutMs;
  if (crossOriginIsolated !== undefined) environment.crossOriginIsolated = crossOriginIsolated;
  if (hardwareConcurrency !== undefined) environment.hardwareConcurrency = hardwareConcurrency;
  const result = await resolveWasmThreads(environment, probe);
  signal?.throwIfAborted();
  ort.env.wasm.numThreads = result.threads;
  if (result.nestedWorkers === false) {
    onLog?.('Nested worker probe did not start, so ONNX Runtime runs on 1 thread (slower).');
  }
  return result;
}

/**
 * Creates an ONNX Runtime InferenceSession with optional WebGPU -> WASM fallback.
 */
export async function createOrtSession(ort, modelBytes, {
  backend,
  executionProviders,
  graphOptimizationLevel = 'all',
  sessionOptions = {},
  fallbackToWasm = true,
  signal,
  onFallback,
  onLog,
} = {}) {
  if (!ort?.InferenceSession?.create) {
    throw new TypeError('createOrtSession requires an ONNX Runtime Web module');
  }
  signal?.throwIfAborted();
  const providers = executionProviders?.length
    ? [...executionProviders]
    : [backend || 'wasm'];
  const primary = providers[0];
  const baseOptions = { graphOptimizationLevel, ...sessionOptions };
  try {
    const session = await ort.InferenceSession.create(modelBytes, {
      ...baseOptions,
      executionProviders: providers,
    });
    if (signal?.aborted) {
      await session.release?.().catch(() => {});
      signal.throwIfAborted();
    }
    return { session, backend: primary };
  } catch (error) {
    if (!fallbackToWasm || primary !== 'webgpu' || isAbortError(error, signal)) {
      throw error;
    }
    onFallback?.(error, 'create');
    if (!onFallback) {
      onLog?.(`WebGPU session initialization failed (${error?.message || error}); falling back to WebAssembly CPU`);
    }
    signal?.throwIfAborted();
    const session = await ort.InferenceSession.create(modelBytes, {
      ...baseOptions,
      executionProviders: ['wasm'],
    });
    if (signal?.aborted) {
      await session.release?.().catch(() => {});
      signal.throwIfAborted();
    }
    return { session, backend: 'wasm' };
  }
}

/**
 * Creates a reusable, memoized ONNX Runtime Web worker runtime controller.
 *
 * Designed to be instantiated at module top level in a Web Worker without performing any
 * async work until the first message triggers `configure()`, `selectBackend()`,
 * `createSession()`, `withSession()`, or `runWithFallback()`.
 */
export function createOrtWorkerRuntime(ort, {
  wasmPaths,
  wasmBinary,
  loadWasmBinary,
  logLevel,
  maxThreads = 8,
  reserve = 0,
  probeUrl,
  probeTimeoutMs,
  crossOriginIsolated,
  hardwareConcurrency,
  probe,
  gpu,
  powerPreference = 'high-performance',
  minStorageBufferBindingSize = 0,
  minBufferSize = 0,
  allowSoftware = false,
  probeExplicitWebGpu = false,
  graphOptimizationLevel = 'all',
  sessionOptions = {},
  stickyFallback = true,
  onLog,
} = {}) {
  if (!ort?.env?.wasm) throw new TypeError('createOrtWorkerRuntime requires an ONNX Runtime Web module');

  // Apply synchronous settings immediately so callers inspecting wasmPaths/logLevel see them,
  // while deferring async nested-worker thread probing until configure().
  if (wasmPaths !== undefined) ort.env.wasm.wasmPaths = wasmPaths;
  if (wasmBinary !== undefined) ort.env.wasm.wasmBinary = wasmBinary;
  if (logLevel !== undefined) ort.env.logLevel = logLevel;

  let configPromise = null;
  let configResult = null;
  let webgpuFailed = false;

  async function configure(overrides = {}) {
    const signal = overrides.signal;
    signal?.throwIfAborted();
    if (!configPromise) {
      const pending = (async () => {
        const binary = overrides.wasmBinary ?? wasmBinary
          ?? (loadWasmBinary ? await loadWasmBinary({ signal }) : undefined);
        return configureOrtWasm(ort, {
          wasmPaths: overrides.wasmPaths ?? wasmPaths,
          wasmBinary: binary,
          logLevel: overrides.logLevel ?? logLevel,
          maxThreads: overrides.maxThreads !== undefined ? overrides.maxThreads : maxThreads,
          reserve: overrides.reserve ?? reserve,
          probeUrl: overrides.probeUrl ?? probeUrl,
          probeTimeoutMs: overrides.probeTimeoutMs ?? probeTimeoutMs,
          crossOriginIsolated: overrides.crossOriginIsolated ?? crossOriginIsolated,
          hardwareConcurrency: overrides.hardwareConcurrency ?? hardwareConcurrency,
          probe: overrides.probe ?? probe,
          signal,
          onLog: overrides.onLog ?? onLog,
        });
      })();
      configPromise = pending;
      try {
        configResult = await pending;
      } catch (error) {
        if (configPromise === pending) configPromise = null;
        throw error;
      }
    }
    const result = await configPromise;
    signal?.throwIfAborted();
    return result;
  }

  function probeWebGpu(overrides = {}) {
    return probeWebGpuAdapter({
      gpu: overrides.gpu ?? gpu,
      powerPreference: overrides.powerPreference ?? powerPreference,
      minStorageBufferBindingSize: overrides.minStorageBufferBindingSize ?? minStorageBufferBindingSize,
      minBufferSize: overrides.minBufferSize ?? minBufferSize,
      allowSoftware: overrides.allowSoftware ?? allowSoftware,
    });
  }

  async function selectBackend(requested = 'auto', overrides = {}) {
    await configure({ signal: overrides.signal, onLog: overrides.onLog });
    if (requested === 'wasm') return 'wasm';
    if (stickyFallback && webgpuFailed && (requested === 'auto' || overrides.respectStickyFallback !== false)) {
      return 'wasm';
    }
    const { backend } = await selectOrtExecutionProvider({
      requested,
      gpu: overrides.gpu ?? gpu,
      powerPreference: overrides.powerPreference ?? powerPreference,
      minStorageBufferBindingSize: overrides.minStorageBufferBindingSize ?? minStorageBufferBindingSize,
      minBufferSize: overrides.minBufferSize ?? minBufferSize,
      allowSoftware: overrides.allowSoftware ?? allowSoftware,
      probeExplicitWebGpu: overrides.probeExplicitWebGpu ?? probeExplicitWebGpu,
      onLog: overrides.onLog ?? onLog,
    });
    return backend;
  }

  function loadModel(asset, fetchOptions = {}) {
    return fetchModel(asset, fetchOptions);
  }

  async function createSession(modelBytes, options = {}) {
    const { threads } = await configure({ signal: options.signal, onLog: options.onLog });
    const requested = options.backend ?? (options.executionProviders ? undefined : 'auto');
    let executionProviders = options.executionProviders;
    if (!executionProviders) {
      const selected = await selectBackend(requested, options);
      executionProviders = [selected];
    }
    const fallbackToWasm = options.fallbackToWasm ?? (requested !== 'webgpu' || options.fallbackFromExplicitWebGpu !== false);
    const created = await createOrtSession(ort, modelBytes, {
      executionProviders,
      graphOptimizationLevel: options.graphOptimizationLevel ?? graphOptimizationLevel,
      sessionOptions: { ...sessionOptions, ...options.sessionOptions },
      fallbackToWasm,
      signal: options.signal,
      onFallback: (error, phase) => {
        if (stickyFallback) webgpuFailed = true;
        if (options.onFallback) options.onFallback(error, phase);
        else (options.onLog ?? onLog)?.(`WebGPU failed (${error?.message || error}); falling back to WebAssembly CPU`);
      },
      onLog: options.onLog ?? onLog,
    });
    return { ...created, threads };
  }

  async function runWithFallback(requestedBackend, fn, options = {}) {
    const { threads } = await configure({ signal: options.signal, onLog: options.onLog });
    const backend = await selectBackend(requestedBackend, options);
    const allowFallback = options.fallbackToWasm ?? true;
    try {
      const result = await fn(backend, { threads, ort });
      return { result, backend, threads };
    } catch (error) {
      if (
        !allowFallback
        || backend !== 'webgpu'
        || isAbortError(error, options.signal)
        || options.shouldNotFallback?.(error)
      ) {
        throw error;
      }
      if (stickyFallback) webgpuFailed = true;
      if (options.onFallback) options.onFallback(error, 'run');
      else (options.onLog ?? onLog)?.(`WebGPU failed (${error?.message || error}); continuing on WebAssembly CPU`);
      options.signal?.throwIfAborted();
      const result = await fn('wasm', { threads, ort });
      return { result, backend: 'wasm', threads };
    }
  }

  async function withSession(modelBytes, fn, options = {}) {
    const requestedBackend = options.backend ?? 'auto';
    return runWithFallback(requestedBackend, async (backend, meta) => {
      const { session } = await createOrtSession(ort, modelBytes, {
        executionProviders: [backend],
        graphOptimizationLevel: options.graphOptimizationLevel ?? graphOptimizationLevel,
        sessionOptions: { ...sessionOptions, ...options.sessionOptions },
        fallbackToWasm: false,
        signal: options.signal,
      });
      try {
        return await fn(session, { ...meta, backend });
      } finally {
        await session.release?.().catch(() => {});
      }
    }, options);
  }

  function createAdaptiveOrt({
    webgpuAvailable = false,
    onProviderSelected = null,
    onFallback = null,
  } = {}) {
    return {
      Tensor: ort.Tensor,
      InferenceSession: {
        async create(bytes, options = {}) {
          await configure();
          const configured = Array.isArray(options.executionProviders) && options.executionProviders.length
            ? options.executionProviders
            : ['wasm'];
          const allowGpu = webgpuAvailable && !(stickyFallback && webgpuFailed) && configured.includes('webgpu');
          const requested = allowGpu
            ? (configured.includes('wasm') ? [...configured] : [...configured, 'wasm'])
            : (configured.filter((provider) => provider !== 'webgpu').length
              ? configured.filter((provider) => provider !== 'webgpu')
              : ['wasm']);
          const wasmOptions = { ...options, executionProviders: ['wasm'] };

          let activeProvider = allowGpu ? 'webgpu' : 'wasm';
          let innerSession;
          if (allowGpu) {
            try {
              innerSession = await ort.InferenceSession.create(bytes, {
                ...options,
                executionProviders: requested,
              });
            } catch (error) {
              if (stickyFallback) webgpuFailed = true;
              onFallback?.(error, 'create');
              activeProvider = 'wasm';
              innerSession = await ort.InferenceSession.create(bytes, wasmOptions);
            }
          } else {
            innerSession = await ort.InferenceSession.create(bytes, wasmOptions);
          }

          onProviderSelected?.(activeProvider);
          let modelBytes = bytes;
          return {
            get inputNames() { return innerSession.inputNames; },
            get outputNames() { return innerSession.outputNames; },
            async run(inputs) {
              try {
                return await innerSession.run(inputs);
              } catch (error) {
                if (activeProvider !== 'webgpu' || !modelBytes) throw error;
                if (stickyFallback) webgpuFailed = true;
                onFallback?.(error, 'run');
                await innerSession.release?.().catch(() => {});
                activeProvider = 'wasm';
                innerSession = await ort.InferenceSession.create(modelBytes, wasmOptions);
                onProviderSelected?.('wasm');
                return innerSession.run(inputs);
              }
            },
            async release() {
              modelBytes = null;
              return innerSession.release?.();
            },
          };
        },
      },
    };
  }

  return Object.freeze({
    configure,
    probeWebGpu,
    selectBackend,
    loadModel,
    createSession,
    withSession,
    runWithFallback,
    createAdaptiveOrt,
    markWebGpuFailed() { webgpuFailed = true; },
    resetWebGpuFallback() { webgpuFailed = false; },
    get webgpuFailed() { return webgpuFailed; },
    get ort() { return ort; },
    get threads() { return configResult?.threads ?? ort.env.wasm.numThreads ?? 1; },
    get nestedWorkers() { return configResult?.nestedWorkers ?? null; },
    get version() { return ort.env.versions?.web ?? ''; },
  });
}
