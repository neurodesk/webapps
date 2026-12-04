import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createWorkerEmitter,
  fetchModel,
  canStartNestedWorkers,
  getOptimalWasmThreads,
  installWorkerRouter,
  prepareRasWorkerInput,
  resolveWasmThreads,
  WorkerSession,
} from '../src/worker/index.js';

test('worker router installs synchronously and starts services only on dispatch', async () => {
  const calls = [];
  const scope = { postMessage: message => calls.push(message), onmessage: null };
  let servicesStarted = false;
  installWorkerRouter({
    scope,
    getServices: async () => {
      servicesStarted = true;
      return { ready: true };
    },
    handlers: {
      init(_data, { services }) { calls.push(services); },
    },
  });
  assert.equal(typeof scope.onmessage, 'function');
  assert.equal(servicesStarted, false);
  await scope.onmessage({ data: { type: 'init', data: {} } });
  assert.equal(servicesStarted, true);
  assert.deepEqual(calls, [{ ready: true }]);
});

test('worker session owns one worker and fans out messages without exposing transport', () => {
  const posted = [];
  const worker = {
    postMessage: (message, transfer) => posted.push({ message, transfer }),
    terminateCalled: false,
    terminate() { this.terminateCalled = true; },
  };
  const session = new WorkerSession({ createWorker: () => worker });
  const received = [];
  session.subscribe((message) => received.push(message));
  session.start();
  session.send({ type: 'init' });
  worker.onmessage({ data: { type: 'initialized' } });
  assert.deepEqual(posted, [{ message: { type: 'init' }, transfer: [] }]);
  assert.deepEqual(received, [{ type: 'initialized' }]);
  session.terminate();
  assert.equal(worker.terminateCalled, true);
});

test('worker session distinguishes pre-start script errors from mid-run crashes and forwards router unhandled rejections', () => {
  const errors = [];
  let worker;
  const session = new WorkerSession({
    createWorker: () => (worker = { postMessage() {}, terminate() {} }),
    onError: (message) => errors.push(message),
  });
  session.start();
  worker.onerror({});
  assert.equal(errors.at(-1), 'Worker error');

  worker.onmessage({ data: { type: 'initialized' } });
  worker.onerror({});
  assert.match(errors.at(-1), /stopped unexpectedly \(often low device memory\)/);

  worker.onmessageerror({});
  assert.match(errors.at(-1), /deserialized \(often low device memory\)/);

  const posted = [];
  const listeners = new Map();
  installWorkerRouter({
    scope: {
      postMessage: (message) => posted.push(message),
      addEventListener: (type, fn) => listeners.set(type, fn),
    },
    handlers: {},
  });
  listeners.get('unhandledrejection')({ reason: new RangeError('Out of memory') });
  assert.deepEqual(posted, [{ type: 'error', message: 'Out of memory', fatal: true }]);
});

test('worker emitter recursively transfers stage buffers', () => {
  let posted;
  const emit = createWorkerEmitter({ postMessage: (message, transfer) => { posted = { message, transfer }; } });
  const bytes = new Uint8Array([1, 2, 3]);
  emit.stageData('segmentation', bytes, 'Result');
  assert.equal(posted.message.type, 'stageData');
  assert.deepEqual(posted.transfer, [bytes.buffer]);
});

test('fetchModel rejects truncated bytes before cache commit', async () => {
  let cached = false;
  await assert.rejects(fetchModel(
    { url: '/model.onnx', cacheKey: 'model', integrity: { bytes: 4 } },
    {
      fetch: async () => ({ ok: true, headers: new Map(), body: null, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }),
      cache: { get: async () => null, set: async () => { cached = true; } },
    },
  ), /size mismatch/);
  assert.equal(cached, false);
});

test('WASM threads are enabled only in a cross-origin-isolated worker', () => {
  assert.equal(getOptimalWasmThreads({ hardwareConcurrency: 12, crossOriginIsolated: false }), 1);
  assert.equal(getOptimalWasmThreads({ hardwareConcurrency: 12, crossOriginIsolated: true }), 12);
  assert.equal(getOptimalWasmThreads({ hardwareConcurrency: Number.NaN, crossOriginIsolated: true }), 1);
});

// A stand-in Worker that does one thing after construction: reply, fail, stay quiet or throw.
function probeWorker(behaviour, seen = []) {
  return class {
    constructor(url, options) {
      seen.push({ url: String(url), options });
      if (behaviour === 'throw') throw new Error('refused');
      this.terminated = false;
      setTimeout(() => {
        if (behaviour === 'reply') this.onmessage?.({ data: 'nested-worker-probe:ok' });
        if (behaviour === 'wrong-reply') this.onmessage?.({ data: 'something else' });
        if (behaviour === 'error') this.onerror?.({ message: '' });
      }, 1);
    }
    terminate() { this.terminated = true; }
  };
}

test('nested-worker probe: a reply means threads can start, anything else means they cannot', async () => {
  const seen = [];
  assert.equal(await canStartNestedWorkers({ WorkerCtor: probeWorker('reply', seen), url: 'probe.js' }), true);
  assert.deepEqual(seen, [{ url: 'probe.js', options: { type: 'module', name: 'nested-worker-probe' } }]);
  assert.equal(await canStartNestedWorkers({ WorkerCtor: probeWorker('error'), url: 'probe.js' }), false);
  assert.equal(await canStartNestedWorkers({ WorkerCtor: probeWorker('wrong-reply'), url: 'probe.js' }), false);
  assert.equal(await canStartNestedWorkers({ WorkerCtor: probeWorker('throw'), url: 'probe.js' }), false);
  assert.equal(await canStartNestedWorkers({ WorkerCtor: probeWorker('quiet'), url: 'probe.js', timeoutMs: 20 }), false);
  assert.equal(await canStartNestedWorkers({ WorkerCtor: undefined, url: 'probe.js' }), false);
  let prevented = false;
  class ErrorPreventingWorker {
    constructor() {
      setTimeout(() => {
        this.onerror?.({ preventDefault() { prevented = true; } });
      }, 1);
    }
    terminate() {}
  }
  assert.equal(await canStartNestedWorkers({ WorkerCtor: ErrorPreventingWorker, url: 'probe.js' }), false);
  assert.equal(prevented, true, 'handled probe errors must cancel default propagation to the outer worker');
});

test('nested-worker probe: the default script is next to runtime.js and replies as the probe expects', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('../src/worker/nested-worker-probe.js', import.meta.url), 'utf8');
  assert.match(source, /self\.postMessage\('nested-worker-probe:ok'\)/);
  const seen = [];
  await canStartNestedWorkers({ WorkerCtor: probeWorker('reply', seen) });
  assert.ok(seen[0].url.endsWith('/src/worker/nested-worker-probe.js'), seen[0].url);
});

test('WASM threads fall back to one when nested workers cannot start, and the probe runs only when it matters', async () => {
  let probes = 0;
  const probeCalls = [];
  const probe = (answer) => async (options) => { probes += 1; probeCalls.push(options); return answer; };
  const isolated = { hardwareConcurrency: 18, crossOriginIsolated: true };
  assert.deepEqual(await resolveWasmThreads(isolated, probe(true)), { threads: 18, nestedWorkers: true });
  assert.deepEqual(await resolveWasmThreads(isolated, probe(false)), { threads: 1, nestedWorkers: false });
  assert.equal(probes, 2);
  assert.deepEqual(await resolveWasmThreads({ ...isolated, probeUrl: 'https://example.test/calmar/wasm/nested-worker-probe.js' }, probe(true)), { threads: 18, nestedWorkers: true });
  assert.deepEqual(probeCalls.at(-1), { url: 'https://example.test/calmar/wasm/nested-worker-probe.js' });
  assert.deepEqual(await resolveWasmThreads({ hardwareConcurrency: 18, crossOriginIsolated: false }, probe(false)), { threads: 1, nestedWorkers: null });
  assert.deepEqual(await resolveWasmThreads({ hardwareConcurrency: 1, crossOriginIsolated: true }, probe(false)), { threads: 1, nestedWorkers: null });
  assert.equal(probes, 3, 'one thread needs no probe');
});

test('RAS input preparation preserves the native header and rewrites an owned copy', () => {
  const headerBytes = new ArrayBuffer(348);
  const prepared = prepareRasWorkerInput({
    imageData: new Uint8Array([1, 2]),
    dims: [2, 1, 1],
    voxelSize: [1, 2, 3],
    headerBytes,
    affine: [[-1, 0, 0, 1], [0, 2, 0, 0], [0, 0, 3, 0], [0, 0, 0, 1]],
  });
  assert.notEqual(prepared.headerBytes, headerBytes);
  assert.deepEqual(new Uint8Array(prepared.origHeaderBytes), new Uint8Array(headerBytes));
  assert.deepEqual([...prepared.rasData], [2, 1]);
  assert.deepEqual(prepared.rasDims, [2, 1, 1]);
  assert.equal(new DataView(prepared.headerBytes).getInt16(254, true), 1);
  assert.equal(new DataView(headerBytes).getInt16(254, true), 0);
});

test('model download progress reports changed percentages rather than network chunks', async () => {
  const events = [];
  let chunks = 0;
  const bytes = await fetchModel({ url: '/model', integrity: { bytes: 1000 } }, {
    fetch: async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => chunks++ < 1000 ? { done: false, value: new Uint8Array([1]) } : { done: true } }) },
    }),
    onProgress: (event) => events.push(event),
  });
  assert.equal(bytes.byteLength, 1000);
  assert.equal(events.length, 101);
  assert.equal(events.at(-1).fraction, 1);
});
