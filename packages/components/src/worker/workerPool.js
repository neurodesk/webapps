// Bounded-concurrency Web Worker pool with AbortSignal cancellation, lazy or eager
// worker startup, optional ready-handshake / startup timeout, broadcasting, and
// per-task or fail-fast error semantics. Pure ESM so browser Web Workers and Node
// worker-thread adapters share one scheduler.

const noop = () => {};

function abortError(signal, fallbackMessage) {
  return signal?.reason ?? new DOMException(fallbackMessage, 'AbortError');
}

/**
 * Default pool concurrency: reserves `reserve` thread(s) for the calling thread and
 * caps at `maxWorkers`, always returning at least 1.
 */
export function defaultWorkerCount({
  maxWorkers = 4,
  reserve = 1,
  hardwareConcurrency = globalThis.navigator?.hardwareConcurrency ?? 2,
} = {}) {
  const cores = Number.isFinite(hardwareConcurrency) ? Math.floor(hardwareConcurrency) : 2;
  const available = Math.max(1, cores - reserve);
  return Math.max(1, Math.min(maxWorkers, available));
}

function defaultParseReply(data, job, errorMessage) {
  if (job?.matchId !== undefined && data?.id !== job.matchId) {
    return { ignore: true };
  }
  if (data?.type === 'progress') {
    job?.onProgress?.(data);
    return { ignore: true };
  }
  if (data?.type === 'error') {
    const error = new Error(data.message || errorMessage);
    if (data.error?.name) error.name = data.error.name;
    return { error };
  }
  if (data?.error !== undefined && data.error !== null) {
    const error = data.error instanceof Error ? data.error : new Error(String(data.error));
    if (data.log !== undefined) error.log = data.log;
    return { error };
  }
  return { value: data };
}

/**
 * Creates a bounded-concurrency pool of Worker-like instances.
 *
 * Each worker processes one task at a time. Callers can schedule work dynamically with
 * `pool.run(task)`, stream batches with `pool.forEach(items, buildTask, onResult)` or
 * collect ordered arrays with `pool.map(items, buildTask)`.
 */
export function createWorkerPool({
  createWorker,
  size = defaultWorkerCount(),
  signal,
  abortMessage = 'Worker pool cancelled',
  errorMessage = 'A pool worker failed.',
  closedMessage = 'The worker pool is closed.',
  lazy = true,
  startTimeoutMs = 0,
  startTimeoutMessage = 'A pool worker did not start.',
  initWorker = null,
  isReadyMessage = null,
  waitUntilReady = false,
  parseReply = null,
  taskErrorMode = 'reject-task',
} = {}) {
  if (typeof createWorker !== 'function') {
    throw new TypeError('createWorkerPool requires createWorker');
  }
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError('size must be a positive whole number.');
  }

  const live = [];
  const idle = [];
  const waiting = [];
  const busy = new Map();
  const exits = [];
  let stopped = null;
  let readyCount = 0;
  let startTimer = null;
  let ids = 0;

  function clearStartTimer() {
    if (startTimer !== null) {
      clearTimeout(startTimer);
      startTimer = null;
    }
  }

  function armStartTimer() {
    if (startTimeoutMs > 0 && startTimer === null && !stopped && readyCount < live.length) {
      startTimer = setTimeout(() => stop(new Error(startTimeoutMessage)), startTimeoutMs);
    }
  }

  function stop(reason) {
    if (stopped) return;
    stopped = reason;
    signal?.removeEventListener('abort', onAbort);
    clearStartTimer();
    for (const record of live) {
      record.worker.onmessage = noop;
      record.worker.onerror = noop;
      record.worker.onmessageerror = noop;
      exits.push(Promise.resolve(record.worker.terminate()).catch(() => {}));
    }
    for (const job of busy.values()) job.reject(reason);
    for (const job of waiting) job.reject(reason);
    busy.clear();
    waiting.length = 0;
    idle.length = 0;
  }

  function onAbort() {
    stop(abortError(signal, abortMessage));
  }

  function startOne() {
    const index = live.length;
    let worker;
    try {
      worker = createWorker(index);
    } catch (error) {
      stop(error);
      throw error;
    }
    const record = { worker, index, ready: !waitUntilReady };
    live.push(record);

    worker.onerror = (event) => {
      event?.preventDefault?.();
      stop(event?.error ?? new Error(event?.message || errorMessage));
    };
    worker.onmessageerror = (event) => {
      event?.preventDefault?.();
      stop(new Error(errorMessage));
    };
    worker.onmessage = (event) => {
      if (stopped) return;
      const data = event?.data;
      if (isReadyMessage?.(data)) {
        if (!record.readySignalSeen) {
          record.readySignalSeen = true;
          readyCount += 1;
          if (readyCount >= (lazy ? live.length : size)) clearStartTimer();
        }
        if (!record.ready) {
          record.ready = true;
          idle.push(record);
          pump();
        }
        return;
      }

      const job = busy.get(worker);
      if (!job) {
        if (!record.ready || !parseReply) {
          let parsed;
          try {
            parsed = parseReply
              ? parseReply(data, null)
              : defaultParseReply(data, null, errorMessage);
          } catch (error) {
            parsed = { error };
          }
          if (parsed?.error) stop(parsed.error);
        }
        return;
      }

      let parsed;
      try {
        parsed = parseReply
          ? parseReply(data, job)
          : defaultParseReply(data, job, errorMessage);
      } catch (error) {
        parsed = { error };
      }
      if (!parsed || parsed.ignore) return;

      busy.delete(worker);
      if (parsed.error) {
        if (taskErrorMode === 'fail-pool') {
          stop(parsed.error);
          job.reject(parsed.error);
          return;
        }
        job.reject(parsed.error);
        if (!stopped) {
          idle.push(record);
          pump();
        }
        return;
      }

      if (job.onResolve) {
        try {
          job.onResolve(parsed.value);
        } catch (error) {
          if (taskErrorMode === 'fail-pool') {
            stop(error);
            job.reject(error);
            return;
          }
          job.reject(error);
          if (!stopped) {
            idle.push(record);
            pump();
          }
          return;
        }
        if (signal?.aborted && !stopped) onAbort();
        if (stopped) {
          job.reject(stopped);
          return;
        }
      }

      job.resolve(job.discardValue ? undefined : parsed.value);
      if (!stopped) {
        idle.push(record);
        pump();
      }
    };

    if (initWorker) {
      try {
        initWorker(worker, index);
      } catch (error) {
        stop(error);
        throw error;
      }
    }
    armStartTimer();
    return record;
  }

  function pump() {
    while (!stopped && waiting.length > 0) {
      if (signal?.aborted) {
        onAbort();
        return;
      }
      let record = idle.pop() ?? null;
      if (!record && live.length < size) {
        try {
          const started = startOne();
          if (started.ready) record = started;
        } catch {
          return;
        }
      }
      if (!record) return;

      const job = waiting.shift();
      const taskId = ++ids;
      job.taskId = taskId;

      let prepared;
      try {
        prepared = job.prepare ? job.prepare(taskId) : job.payload;
      } catch (error) {
        if (!stopped) idle.push(record);
        if (taskErrorMode === 'fail-pool') {
          stop(error);
          job.reject(stopped ?? error);
          return;
        }
        job.reject(stopped ?? error);
        continue;
      }

      if (signal?.aborted && !stopped) onAbort();
      if (stopped) {
        job.reject(stopped);
        return;
      }

      const message = prepared && Object.hasOwn(prepared, 'message') ? prepared.message : prepared;
      const transfer = prepared && Object.hasOwn(prepared, 'transfer') ? prepared.transfer : undefined;
      if (prepared && Object.hasOwn(prepared, 'matchId')) job.matchId = prepared.matchId;
      if (prepared && Object.hasOwn(prepared, 'meta')) job.meta = prepared.meta;

      busy.set(record.worker, job);
      try {
        if (transfer !== undefined) record.worker.postMessage(message, transfer);
        else record.worker.postMessage(message);
      } catch (error) {
        busy.delete(record.worker);
        if (!stopped) idle.push(record);
        if (taskErrorMode === 'fail-pool') {
          stop(error);
          job.reject(error);
          return;
        }
        job.reject(error);
      }
    }
  }

  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) {
    onAbort();
  } else if (!lazy) {
    try {
      for (let i = 0; i < size; i += 1) {
        const record = startOne();
        if (record.ready) idle.push(record);
      }
    } catch {
      // `stop()` already recorded the startup error; any run/map call will reject with it.
    }
  }

  function run(task) {
    if (stopped) return Promise.reject(stopped);
    if (signal?.aborted) {
      onAbort();
      return Promise.reject(stopped);
    }
    return new Promise((resolve, reject) => {
      const job = typeof task === 'function'
        ? { prepare: task, resolve, reject }
        : {
            prepare: typeof task?.prepare === 'function' ? task.prepare : null,
            payload: task,
            onProgress: task?.onProgress ?? null,
            onResolve: task?.onResolve ?? null,
            discardValue: Boolean(task?.discardValue),
            matchId: task?.matchId,
            meta: task?.meta,
            resolve,
            reject,
          };
      waiting.push(job);
      pump();
    });
  }

  async function forEach(items, buildTask, onResult = null) {
    if (stopped) throw stopped;
    if (signal?.aborted) {
      onAbort();
      throw stopped;
    }
    if (!items.length) return;
    const promises = items.map((item, index) => run({
      prepare: (taskId) => buildTask(item, index, taskId),
      onResolve: onResult ? (value) => onResult(value, item, index) : null,
      discardValue: true,
    }));
    await Promise.all(promises);
  }

  async function map(items, buildTask, { onResult = null } = {}) {
    if (stopped) throw stopped;
    if (signal?.aborted) {
      onAbort();
      throw stopped;
    }
    if (!items.length) return [];
    const results = new Array(items.length);
    await forEach(items, buildTask, (value, item, index) => {
      const mapped = onResult ? onResult(value, item, index) : value;
      results[index] = mapped;
    });
    return results;
  }

  function broadcast(message, transfer) {
    if (stopped) throw stopped;
    for (const record of live) {
      if (transfer !== undefined) record.worker.postMessage(message, transfer);
      else record.worker.postMessage(message);
    }
  }

  function close() {
    stop(new Error(closedMessage));
    return Promise.all(exits).then(() => undefined);
  }

  return Object.freeze({
    run,
    forEach,
    map,
    broadcast,
    close,
    get size() { return size; },
    get started() { return live.length; },
    get closed() { return Boolean(stopped); },
  });
}
