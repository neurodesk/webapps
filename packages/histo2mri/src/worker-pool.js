// A small pool of shortlist workers (browser module Workers or Node worker_threads), each with
// its own instance of the WebAssembly module. Shards are handed out from one queue, so a fast
// worker takes more of them; results are merged exactly, in any order.

// Node resolves the worker from this name; browsers use the literal `new Worker(new URL(...))`
// below, the form bundlers (Vite, webpack, esbuild) recognise and bundle as a module worker.
const NODE_WORKER = './shortlist-worker.js';

/** Default worker factory: Node worker_threads in Node, a module Worker in browsers. */
export async function defaultWorkerFactory() {
  const isNode = typeof process !== 'undefined' && !!process.versions?.node;
  if (!isNode) {
    const w = new Worker(new URL('./shortlist-worker.js', import.meta.url), { type: 'module' });
    return {
      post: (m, t) => w.postMessage(m, t),
      onMessage: (fn) => w.addEventListener('message', (e) => fn(e.data)),
      onError: (fn) => w.addEventListener('error', (e) => fn(e.error ?? new Error(e.message))),
      terminate: () => w.terminate(),
    };
  }
  const { Worker: NodeWorker } = await import('node:worker_threads');
  const w = new NodeWorker(new URL(NODE_WORKER, import.meta.url));
  return {
    post: (m, t) => w.postMessage(m, t),
    onMessage: (fn) => w.on('message', fn),
    onError: (fn) => w.on('error', fn),
    terminate: () => w.terminate(),
  };
}

function abortError(signal) {
  return signal?.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

export class WorkerPool {
  /**
   * @param {WebAssembly.Module} module
   * @param {number} size
   * @param {() => Promise<object>} [factory]
   * @param {{ signal?: AbortSignal }} [options]
   */
  static async create(module, size, factory = defaultWorkerFactory, { signal } = {}) {
    if (signal?.aborted) throw abortError(signal);
    const pool = new WorkerPool();
    pool.size = size;
    pool.workers = [];
    pool.maxWasmBytes = 0;
    const created = [];
    let failed = false;
    const cleanup = () => {
      failed = true;
      for (const s of created) s.w.terminate();
      created.length = 0;
    };
    let onAbort;
    const aborted = signal
      ? new Promise((_, reject) => {
          onAbort = () => {
            cleanup();
            reject(abortError(signal));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;
    try {
      const startAll = Promise.all(
        Array.from({ length: size }, async () => {
          const w = await factory();
          if (failed || signal?.aborted) {
            w.terminate();
            throw abortError(signal);
          }
          const state = { w, pending: new Map(), ready: null };
          created.push(state);
          state.ready = new Promise((resolve, reject) => {
            w.onMessage((m) => {
              if (m.type === 'ready') return resolve();
              const p = state.pending.get(m.id);
              if (m.type === 'error' && m.id === -1) return reject(new Error(m.message));
              if (!p) return;
              state.pending.delete(m.id);
              if (m.type === 'error') p.reject(new Error(m.message));
              else p.resolve(m);
            });
            w.onError((e) => {
              reject(e);
              for (const p of state.pending.values()) p.reject(e);
              state.pending.clear();
            });
          });
          w.post({ type: 'init', module });
          await state.ready;
          return state;
        }),
      );
      startAll.catch(() => {});
      pool.workers = aborted ? await Promise.race([startAll, aborted]) : await startAll;
    } catch (error) {
      cleanup();
      throw error;
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
    pool.nextId = 1;
    return pool;
  }

  /** Send a job to every worker. */
  setJob(jobId, bytes) {
    for (const s of this.workers) {
      const copy = bytes.slice().buffer;
      s.w.post({ type: 'job', jobId, bytes: copy }, [copy]);
    }
  }

  /**
   * Run all shards. `makeShard(i)` returns { z0, nz, ny, nx, image: ArrayBuffer, mask: ArrayBuffer }
   * (copied just before sending, so at most one shard per worker is in flight).
   * @returns {Promise<{ parts: ArrayBuffer[], seconds: number[] }>}
   */
  async runShards(jobId, nShards, makeShard, { signal, onShard } = {}) {
    if (signal?.aborted) throw abortError(signal);
    const parts = [];
    const seconds = [];
    let next = 0;
    let done = 0;
    const onAbort = () => {
      const err = abortError(signal);
      for (const s of this.workers) {
        for (const p of s.pending.values()) p.reject(err);
        s.pending.clear();
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const runOne = async (s) => {
      while (next < nShards) {
        if (signal?.aborted) throw abortError(signal);
        const i = next++;
        const sh = makeShard(i);
        const id = this.nextId++;
        const reply = await new Promise((resolve, reject) => {
          s.pending.set(id, { resolve, reject });
          s.w.post({ type: 'scan', id, jobId, ...sh }, [sh.image, sh.mask]);
        });
        parts.push(reply.bytes);
        seconds.push(reply.seconds);
        this.maxWasmBytes = Math.max(this.maxWasmBytes, reply.wasmBytes);
        done++;
        onShard?.(done, nShards);
      }
    };
    try {
      await Promise.all(this.workers.map(runOne));
      return { parts, seconds };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  terminate() {
    const err = Object.assign(new Error('Worker pool terminated.'), { name: 'AbortError' });
    for (const s of this.workers) {
      for (const p of s.pending.values()) p.reject(err);
      s.pending.clear();
      s.w.terminate();
    }
    this.workers = [];
  }
}
