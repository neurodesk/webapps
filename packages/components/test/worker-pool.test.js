import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createWorkerPool,
  createWorkerRpcClient,
  defaultWorkerCount,
  runWorkerTask,
} from '../src/worker/index.js';

function makeFakeWorkerSpawner({ delayMs = 2, handle = (msg) => ({ id: msg.id, value: msg.value * 2 }) } = {}) {
  const workers = [];
  const createWorker = () => {
    const worker = {
      sent: [],
      terminated: false,
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage(message, transfer) {
        const cloned = structuredClone(message, transfer ? { transfer } : undefined);
        worker.sent.push({ message: cloned, transfer });
        const delay = typeof delayMs === 'function' ? delayMs(cloned, worker) : delayMs;
        if (delay < 0) return; // stays silent (e.g. for timeout / abort tests)
        setTimeout(() => {
          if (worker.terminated) return;
          const reply = handle(cloned, worker);
          if (reply !== undefined) worker.onmessage?.({ data: reply });
        }, delay);
      },
      terminate() {
        worker.terminated = true;
      },
    };
    workers.push(worker);
    return worker;
  };
  return { workers, createWorker };
}

test('runWorkerTask resolves with terminal reply, forwards intermediate messages, and terminates worker', async () => {
  const progressEvents = [];
  let terminated = false;
  let receivedTransfer = null;
  const payload = new Uint8Array([1, 2, 3, 4]);

  const result = await runWorkerTask({
    createWorker: () => ({
      postMessage(message, transfer) {
        receivedTransfer = transfer;
        setTimeout(() => {
          this.onmessage?.({ data: { type: 'progress', value: 0.5 } });
          this.onmessage?.({ data: { type: 'done', sum: message.data.byteLength } });
        }, 1);
      },
      terminate() { terminated = true; },
    }),
    message: { data: payload.buffer },
    transfer: [payload.buffer],
    onMessage: (data) => {
      if (data.type !== 'progress') return false;
      progressEvents.push(data.value);
      return true;
    },
    selectResult: (data) => {
      if (data.type === 'done') return data.sum;
      throw new Error('unexpected message');
    },
  });

  assert.equal(result, 4);
  assert.deepEqual(progressEvents, [0.5]);
  assert.equal(terminated, true);
  assert.deepEqual(receivedTransfer, [payload.buffer]);
});

test('runWorkerTask cancels cleanly via AbortSignal, handles sync postMessage throws, and terminates on worker errors', async () => {
  // Already-aborted signal never spawns a worker.
  let spawned = false;
  await assert.rejects(
    runWorkerTask({
      createWorker: () => { spawned = true; return {}; },
      message: {},
      signal: AbortSignal.abort(),
    }),
    { name: 'AbortError' },
  );
  assert.equal(spawned, false);

  // Mid-flight abort terminates the worker.
  const silent = makeFakeWorkerSpawner({ delayMs: -1 });
  const controller = new AbortController();
  const pending = runWorkerTask({
    createWorker: silent.createWorker,
    message: { value: 1 },
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(silent.workers[0].terminated, true);

  // Synchronous postMessage error terminates the worker and rejects.
  let brokenTerminated = false;
  await assert.rejects(
    runWorkerTask({
      createWorker: () => ({
        postMessage() { throw new DOMException('Uncloneable', 'DataCloneError'); },
        terminate() { brokenTerminated = true; },
      }),
      message: {},
    }),
    { name: 'DataCloneError' },
  );
  assert.equal(brokenTerminated, true);

  // Worker error event prevents default propagation and rejects.
  const crashing = makeFakeWorkerSpawner({ delayMs: -1 });
  const crashed = runWorkerTask({ createWorker: crashing.createWorker, message: {} });
  let prevented = false;
  crashing.workers[0].onerror({ message: 'oom', preventDefault() { prevented = true; } });
  await assert.rejects(crashed, /oom/);
  assert.equal(prevented, true);
  assert.equal(crashing.workers[0].terminated, true);

  // Timeout rejects and terminates.
  const slow = makeFakeWorkerSpawner({ delayMs: -1 });
  await assert.rejects(
    runWorkerTask({ createWorker: slow.createWorker, message: {}, timeoutMs: 15, errorMessage: 'Timed task' }),
    /timed out/,
  );
  assert.equal(slow.workers[0].terminated, true);
});

test('createWorkerRpcClient correlates out-of-order replies by id and rejects pending calls on error or dispose', async () => {
  const { workers, createWorker } = makeFakeWorkerSpawner({
    delayMs: (msg) => (msg.id === 1 ? 15 : 2),
    handle: (msg) => ({ id: msg.id, result: msg.x + 10 }),
  });
  const client = createWorkerRpcClient({ createWorker, startId: 1 });
  const [a, b] = await Promise.all([
    client.request({ x: 1 }),
    client.request({ x: 2 }),
  ]);
  assert.equal(a.result, 11);
  assert.equal(b.result, 12);
  assert.equal(client.pendingCount, 0);

  // Disposing rejects in-flight and future requests.
  const slow = makeFakeWorkerSpawner({ delayMs: -1 });
  const disposable = createWorkerRpcClient({ createWorker: slow.createWorker });
  const inflight = disposable.request({ x: 9 });
  await disposable.dispose();
  await assert.rejects(inflight, /disposed/);
  await assert.rejects(disposable.request({ x: 10 }), /disposed/);
  assert.equal(slow.workers[0].terminated, true);

  // Crash rejects pending and subsequent calls.
  const crashing = makeFakeWorkerSpawner({ delayMs: -1 });
  const crashedClient = createWorkerRpcClient({ createWorker: crashing.createWorker });
  const call = crashedClient.request({ x: 3 });
  crashing.workers[0].onerror({ message: 'worker crashed', preventDefault() {} });
  await assert.rejects(call, /worker crashed/);
  await assert.rejects(crashedClient.request({ x: 4 }), /worker crashed/);
  assert.equal(workers.length, 1);
});

test('defaultWorkerCount reserves calling thread and enforces upper/lower bounds', () => {
  assert.equal(defaultWorkerCount({ hardwareConcurrency: 1, maxWorkers: 4 }), 1);
  assert.equal(defaultWorkerCount({ hardwareConcurrency: 2, maxWorkers: 4 }), 1);
  assert.equal(defaultWorkerCount({ hardwareConcurrency: 5, maxWorkers: 4 }), 4);
  assert.equal(defaultWorkerCount({ hardwareConcurrency: 32, maxWorkers: 8 }), 8);
  assert.equal(defaultWorkerCount({ hardwareConcurrency: Number.NaN, maxWorkers: 4 }), 1);
});

test('createWorkerPool bounds concurrency, preserves map order, and closes workers cleanly', async () => {
  let active = 0;
  let peak = 0;
  const workers = [];
  const createWorker = () => {
    const worker = {
      terminated: false,
      postMessage(message) {
        active += 1;
        peak = Math.max(peak, active);
        setTimeout(() => {
          active -= 1;
          if (worker.terminated) return;
          worker.onmessage?.({ data: { id: message.id, squared: message.value * message.value } });
        }, message.value === 1 ? 20 : 2);
      },
      terminate() {
        worker.terminated = true;
      },
    };
    workers.push(worker);
    return worker;
  };

  const pool = createWorkerPool({ createWorker, size: 2 });
  const items = [1, 2, 3, 4, 5, 6];
  const results = await pool.map(
    items,
    (value, index) => ({ message: { id: index, value }, matchId: index }),
    { onResult: (reply) => reply.squared },
  );
  assert.deepEqual(results, [1, 4, 9, 16, 25, 36]);
  assert.equal(pool.started, 2);
  assert.equal(peak, 2);

  await pool.close();
  assert.equal(pool.closed, true);
  assert.ok(workers.every((worker) => worker.terminated));
  await assert.rejects(pool.run({ message: { id: 99, value: 1 } }), /closed/);
});

test('createWorkerPool supports lazy prepare, per-task errors, worker crashes, and cancellation', async () => {
  const spawner = makeFakeWorkerSpawner({
    delayMs: 4,
    handle: (msg) => (msg.bad ? { id: msg.id, error: 'bad item', log: ['detail'] } : { id: msg.id, ok: msg.id }),
  });
  const pool = createWorkerPool({
    createWorker: spawner.createWorker,
    size: 2,
    lazy: true,
    taskErrorMode: 'reject-task',
  });

  // Per-task error rejects only that task and keeps the worker reusable.
  await assert.rejects(
    pool.run({ prepare: (id) => ({ message: { id, bad: true }, matchId: id }) }),
    (error) => error.message === 'bad item' && error.log?.[0] === 'detail',
  );
  const ok = await pool.run({ prepare: (id) => ({ message: { id, bad: false }, matchId: id }) });
  assert.equal(ok.ok, 2);
  assert.equal(pool.started, 1);

  // Worker crash stops the whole pool.
  const silent = makeFakeWorkerSpawner({ delayMs: -1 });
  const crashPool = createWorkerPool({ createWorker: silent.createWorker, size: 1 });
  const first = crashPool.run({ message: { id: 1 } });
  const second = crashPool.run({ message: { id: 2 } });
  silent.workers[0].onerror({ message: 'out of memory', preventDefault() {} });
  await assert.rejects(first, /out of memory/);
  await assert.rejects(second, /out of memory/);
  assert.equal(silent.workers[0].terminated, true);

  // Abort during lazy prepare rejects before postMessage is called.
  const controller = new AbortController();
  const abortSpawner = makeFakeWorkerSpawner({ delayMs: 2 });
  const abortPool = createWorkerPool({
    createWorker: abortSpawner.createWorker,
    size: 1,
    signal: controller.signal,
  });
  await assert.rejects(
    abortPool.run({
      prepare: () => {
        controller.abort();
        return { message: { id: 1 } };
      },
    }),
    { name: 'AbortError' },
  );
  assert.equal(abortSpawner.workers[0].terminated, true);
  assert.deepEqual(abortSpawner.workers[0].sent, []);
  await pool.close();
});

test('createWorkerPool supports initWorker ready handshake, startTimeoutMs, fail-pool errors, and broadcast', async () => {
  // Handshake mode: waitUntilReady defers work until worker posts ready.
  const order = [];
  const handshakeWorkers = [];
  const handshakePool = createWorkerPool({
    createWorker: () => {
      const worker = {
        terminated: false,
        postMessage(message) {
          order.push(message.type);
          if (message.type === 'init') {
            setTimeout(() => !worker.terminated && worker.onmessage?.({ data: { type: 'ready' } }), 5);
          } else if (message.type === 'work') {
            setTimeout(() => !worker.terminated && worker.onmessage?.({ data: { id: message.id, out: message.x + 1 } }), 2);
          }
        },
        terminate() { worker.terminated = true; },
      };
      handshakeWorkers.push(worker);
      return worker;
    },
    size: 2,
    lazy: false,
    initWorker: (worker) => worker.postMessage({ type: 'init' }),
    isReadyMessage: (message) => message?.type === 'ready',
    waitUntilReady: true,
    taskErrorMode: 'fail-pool',
  });
  const mapped = await handshakePool.map([10, 20], (x, index) => ({ message: { type: 'work', id: index, x } }));
  assert.deepEqual(mapped.map((reply) => reply.out), [11, 21]);
  assert.equal(order[0], 'init');
  handshakePool.broadcast({ type: 'broadcast' });
  assert.equal(order.filter((type) => type === 'broadcast').length, 2);
  await handshakePool.close();

  // Startup timeout rejects when workers never signal ready.
  const silent = makeFakeWorkerSpawner({ delayMs: -1 });
  const timeoutPool = createWorkerPool({
    createWorker: silent.createWorker,
    size: 2,
    lazy: false,
    startTimeoutMs: 20,
    startTimeoutMessage: 'worker timed out starting',
    isReadyMessage: (message) => Boolean(message?.ready),
  });
  await assert.rejects(timeoutPool.run({ message: { id: 0 } }), /worker timed out starting/);
  assert.ok(silent.workers.every((worker) => worker.terminated));

  // fail-pool stops pool when onResult throws even on the sole active job.
  const okSpawner = makeFakeWorkerSpawner({ delayMs: 2 });
  const failPool = createWorkerPool({
    createWorker: okSpawner.createWorker,
    size: 1,
    lazy: false,
    taskErrorMode: 'fail-pool',
  });
  await assert.rejects(
    failPool.forEach([1], (value, index) => ({ message: { id: index, value } }), () => {
      throw new Error('display failed');
    }),
    /display failed/,
  );
  assert.equal(okSpawner.workers[0].terminated, true);
});

test('createWorkerPool fails immediately when a worker reports an error before ready, even when another worker succeeds', async () => {
  // Custom parseReply (NODDI init failure pattern): one worker reports ready, the other reports error.
  const initWorkers = [];
  const customPool = createWorkerPool({
    createWorker: (index) => {
      const worker = {
        terminated: false,
        postMessage(message) {
          if (message.type === 'init') {
            setTimeout(() => {
              if (worker.terminated) return;
              if (index === 0) worker.onmessage?.({ data: { type: 'ready' } });
              else worker.onmessage?.({ data: { type: 'error', message: 'noddi.wasm download failed' } });
            }, index === 0 ? 2 : 5);
          }
        },
        terminate() { worker.terminated = true; },
      };
      initWorkers.push(worker);
      return worker;
    },
    size: 2,
    lazy: false,
    initWorker: (worker) => worker.postMessage({ type: 'init' }),
    isReadyMessage: (message) => message?.type === 'ready',
    waitUntilReady: true,
    parseReply: (message) => {
      if (message?.type === 'error') return { error: new Error(message.message) };
      if (message?.type !== 'done') return { ignore: true };
      return { value: message };
    },
    taskErrorMode: 'fail-pool',
  });
  await assert.rejects(
    customPool.forEach([0, 1], (id) => ({ message: { type: 'fit', id } })),
    /noddi\.wasm download failed/,
  );
  assert.ok(initWorkers.every((worker) => worker.terminated));

  // Default parseReply also stops the pool when a pre-ready worker emits { type: 'error' }.
  const defaultWorkers = [];
  const defaultPool = createWorkerPool({
    createWorker: () => {
      const worker = {
        terminated: false,
        postMessage() {
          setTimeout(() => {
            if (!worker.terminated) worker.onmessage?.({ data: { type: 'error', message: 'wasm init failed' } });
          }, 2);
        },
        terminate() { worker.terminated = true; },
      };
      defaultWorkers.push(worker);
      return worker;
    },
    size: 1,
    lazy: false,
    initWorker: (worker) => worker.postMessage({ type: 'init' }),
    isReadyMessage: (message) => message?.type === 'ready',
    waitUntilReady: true,
  });
  await assert.rejects(defaultPool.run({ message: { id: 0 } }), /wasm init failed/);
  assert.equal(defaultWorkers[0].terminated, true);

  // discardValue releases reply objects immediately instead of retaining them across pool.run/forEach.
  const discardSpawner = makeFakeWorkerSpawner({ delayMs: 1 });
  const discardPool = createWorkerPool({ createWorker: discardSpawner.createWorker, size: 1 });
  const seen = [];
  const discarded = await discardPool.run({
    message: { id: 1, value: 7 },
    onResolve: (reply) => seen.push(reply.value),
    discardValue: true,
  });
  assert.equal(discarded, undefined);
  assert.deepEqual(seen, [14]);
  await discardPool.close();
});
