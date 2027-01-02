export function getOptimalWasmThreads(environment = {}) {
  const options = typeof environment === 'number' ? { hardwareConcurrency: environment } : environment;
  const isolated = options.crossOriginIsolated ?? globalThis.crossOriginIsolated;
  if (!isolated) return 1;
  const hardwareConcurrency = options.hardwareConcurrency ?? globalThis.navigator?.hardwareConcurrency;
  let available = Number.isFinite(hardwareConcurrency) ? Math.floor(hardwareConcurrency) : 1;
  if (Number.isInteger(options.reserve) && options.reserve > 0) {
    available = Math.max(1, available - options.reserve);
  }
  if (Number.isFinite(options.maxThreads) && options.maxThreads >= 1) {
    available = Math.min(Math.floor(options.maxThreads), available);
  }
  return Math.max(1, available);
}

const NESTED_WORKER_PROBE_REPLY = 'nested-worker-probe:ok';
const NESTED_WORKER_PROBE_SCRIPT = './nested-worker-probe.js';

/**
 * Whether this worker can start a module worker from a script on the server.
 * Threaded ONNX Runtime WASM starts its threads that way, and waits for them
 * without a timeout: where the browser refuses the script (an embedded
 * browser that serves top-level workers but not nested ones), creating a
 * session never returns. Resolves false on an error, a refusal or no reply
 * within `timeoutMs`; a worker that can start threads replies in milliseconds.
 */
export function canStartNestedWorkers({
  timeoutMs = 5000,
  WorkerCtor = globalThis.Worker,
  url,
} = {}) {
  if (typeof WorkerCtor !== 'function') return Promise.resolve(false);
  return new Promise((resolve) => {
    let worker = null;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { worker?.terminate(); } catch { /* already gone */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      // Keep the literal `new Worker(new URL(...), { type: 'module' })` form for the default
      // browser path so Vite emits a single real worker script even without `assetsInlineLimit: 0`.
      worker = url === undefined && WorkerCtor === globalThis.Worker
        ? new Worker(new URL('./nested-worker-probe.js', import.meta.url), { type: 'module', name: 'nested-worker-probe' })
        : new WorkerCtor(url ?? new URL(NESTED_WORKER_PROBE_SCRIPT, import.meta.url), { type: 'module', name: 'nested-worker-probe' });
    } catch {
      finish(false);
      return;
    }
    worker.onmessage = (event) => finish(event?.data === NESTED_WORKER_PROBE_REPLY);
    worker.onerror = (event) => {
      event?.preventDefault?.();
      finish(false);
    };
    worker.onmessageerror = (event) => {
      event?.preventDefault?.();
      finish(false);
    };
  });
}

/**
 * The number of ONNX Runtime WASM threads this worker can actually use:
 * getOptimalWasmThreads, or 1 when nested workers cannot start here.
 * Pass `environment.probeUrl` to probe from an app-scoped script (e.g. beside
 * the app's ORT worker files) so composite-site COEP/COI scoping matches ORT.
 */
export async function resolveWasmThreads(environment = {}, probe = canStartNestedWorkers) {
  const threads = getOptimalWasmThreads(environment);
  if (threads <= 1) return { threads, nestedWorkers: null };
  const probeUrl = typeof environment === 'object' && environment !== null ? environment.probeUrl : undefined;
  const probeTimeoutMs = typeof environment === 'object' && environment !== null ? environment.probeTimeoutMs : undefined;
  const probeOptions = {};
  if (probeUrl !== undefined) probeOptions.url = probeUrl;
  if (probeTimeoutMs !== undefined) probeOptions.timeoutMs = probeTimeoutMs;
  const nestedWorkers = await (Object.keys(probeOptions).length ? probe(probeOptions) : probe());
  return { threads: nestedWorkers ? threads : 1, nestedWorkers };
}

export function localForageCache(store) {
  return Object.freeze({
    get: (key) => store.getItem(key),
    set: (key, value) => store.setItem(key, value),
    delete: (key) => store.removeItem(key),
  });
}

export function cacheStorageCache(store) {
  return Object.freeze({
    async get(key) {
      const response = await store.match(key);
      return response ? response.arrayBuffer() : null;
    },
    set: (key, value) => store.put(key, new Response(value)),
    delete: (key) => store.delete(key),
  });
}
