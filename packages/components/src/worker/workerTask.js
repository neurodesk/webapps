// Lightweight Promise + AbortSignal helpers for dedicated Web Workers.
// Pure ESM with no DOM/Node imports so browser apps and Node worker-thread adapters share it.
import { collectTransferables } from '../inference/workerProtocol.js';

const noop = () => {};

function abortError(signal, fallbackMessage) {
  return signal?.reason ?? new DOMException(fallbackMessage, 'AbortError');
}

function defaultSelectResult(data, errorMessage) {
  if (data?.type === 'error') {
    const error = new Error(data.message || errorMessage);
    if (data.error?.name) error.name = data.error.name;
    throw error;
  }
  if (data?.error !== undefined && data.error !== null) {
    throw data.error instanceof Error ? data.error : new Error(String(data.error));
  }
  return data;
}

/**
 * Runs one request/response task in a freshly spawned worker and terminates the worker
 * when it resolves, fails, times out, or is aborted via `signal`.
 */
export function runWorkerTask({
  createWorker,
  message,
  transfer,
  autoTransfer = false,
  signal,
  abortMessage = 'Worker task cancelled',
  errorMessage = 'Worker failed',
  timeoutMs = 0,
  onMessage = null,
  selectResult = null,
} = {}) {
  if (typeof createWorker !== 'function') {
    return Promise.reject(new TypeError('runWorkerTask requires createWorker'));
  }
  if (signal?.aborted) {
    return Promise.reject(abortError(signal, abortMessage));
  }

  let worker;
  try {
    worker = createWorker();
  } catch (error) {
    return Promise.reject(error);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (timer !== null) clearTimeout(timer);
      worker.onmessage = noop;
      worker.onerror = noop;
      worker.onmessageerror = noop;
      try {
        worker.terminate();
      } catch {
        // Worker may already be closed.
      }
      if (error) reject(error);
      else resolve(value);
    };

    const onAbort = () => finish(abortError(signal, abortMessage));
    signal?.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => finish(new Error(`${errorMessage} (timed out after ${timeoutMs} ms)`)), timeoutMs);
    }

    worker.onerror = (event) => {
      event?.preventDefault?.();
      finish(event?.error ?? new Error(event?.message || errorMessage));
    };
    worker.onmessageerror = (event) => {
      event?.preventDefault?.();
      finish(new Error(`${errorMessage} (unreadable message)`));
    };
    worker.onmessage = (event) => {
      if (settled) return;
      const data = event?.data;
      try {
        if (onMessage?.(data) === true) return;
        const result = selectResult
          ? selectResult(data)
          : defaultSelectResult(data, errorMessage);
        finish(null, result);
      } catch (error) {
        finish(error);
      }
    };

    try {
      const transferList = transfer !== undefined
        ? transfer
        : (autoTransfer ? collectTransferables(message) : undefined);
      if (transferList !== undefined) worker.postMessage(message, transferList);
      else worker.postMessage(message);
    } catch (error) {
      finish(error);
    }
  });
}

/**
 * Wraps a long-lived Worker with a request-ID RPC map (`{ id, ... }`).
 * Rejects every pending call if the worker crashes, fails deserialization, or is disposed.
 */
export function createWorkerRpcClient({
  createWorker,
  errorMessage = 'Worker failed',
  disposedMessage = 'Worker client was disposed.',
  startId = 0,
  onMessage = null,
  onError = null,
} = {}) {
  if (typeof createWorker !== 'function') {
    throw new TypeError('createWorkerRpcClient requires createWorker');
  }
  const worker = createWorker();
  const pending = new Map();
  let nextId = startId;
  let stoppedError = null;
  let disposed = false;

  const failAll = (error) => {
    for (const entry of pending.values()) {
      entry.cleanup?.();
      entry.reject(error);
    }
    pending.clear();
  };

  worker.onmessage = (event) => {
    const data = event?.data;
    onMessage?.(data);
    const id = data?.id;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    entry.cleanup?.();
    entry.resolve(data);
  };

  worker.onerror = (event) => {
    event?.preventDefault?.();
    const error = onError
      ? onError(event)
      : (event?.error ?? new Error(event?.message || errorMessage));
    stoppedError ??= error;
    failAll(stoppedError);
  };

  worker.onmessageerror = (event) => {
    event?.preventDefault?.();
    const error = onError
      ? onError(event, 'messageerror')
      : new Error(`${errorMessage} (unreadable message)`);
    stoppedError ??= error;
    failAll(stoppedError);
  };

  return Object.freeze({
    request(message, { transfer, signal, abortMessage = 'Worker request cancelled' } = {}) {
      if (disposed) return Promise.reject(new Error(disposedMessage));
      if (stoppedError) return Promise.reject(stoppedError);
      if (signal?.aborted) return Promise.reject(abortError(signal, abortMessage));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          pending.delete(id);
          reject(abortError(signal, abortMessage));
        };
        const cleanup = () => signal?.removeEventListener('abort', onAbort);
        signal?.addEventListener('abort', onAbort, { once: true });
        pending.set(id, { resolve, reject, cleanup });
        try {
          if (transfer !== undefined) worker.postMessage({ ...message, id }, transfer);
          else worker.postMessage({ ...message, id });
        } catch (error) {
          pending.delete(id);
          cleanup();
          reject(error);
        }
      });
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      const error = new Error(disposedMessage);
      stoppedError ??= error;
      failAll(error);
      await Promise.resolve(worker.terminate()).catch(() => {});
    },
    get disposed() { return disposed; },
    get pendingCount() { return pending.size; },
  });
}
