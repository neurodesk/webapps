/**
 * Shared run-ownership and worker lifecycle controller for genomics webapps.
 * Guarantees that:
 * 1. Selecting a new file or starting a new run aborts any active worker immediately.
 * 2. Every asynchronous boundary (worker completion, PNG export, error/finally) verifies
 *    monotonic run ownership so stale runs can never mislabel outputs or clobber newer UI state.
 * 3. Committed files (including examples) emit `nd-files` on the classified input so shell Undo works.
 */
export function createGenomicsRunController({ createWorker, fileInput, onStatus, onLog } = {}) {
  let activeRunId = 0;
  let activeWorker = null;
  let activeAbort = null;

  function terminateWorker() {
    if (activeWorker) {
      activeWorker.terminate();
      activeWorker = null;
    }
  }

  function abortActive() {
    activeRunId += 1;
    terminateWorker();
    if (activeAbort) {
      const controller = activeAbort;
      activeAbort = null;
      controller.abort();
    }
  }

  function announceFiles(files) {
    if (!fileInput || typeof CustomEvent !== 'function') return;
    fileInput.dispatchEvent(new CustomEvent('nd-files', {
      detail: { files: Array.isArray(files) ? files : files ? [files] : [] },
      bubbles: true,
    }));
  }

  function isCurrent(runId, signal) {
    return runId === activeRunId && !signal?.aborted;
  }

  /**
   * Execute one worker task with full run-ownership tracking and cancellation.
   * Returns `{ runId, signal, isCurrent, result }` once the worker posts `{ type: 'done', result }`.
   */
  function startWorkerRun(payload, { signal: externalSignal, onProgress } = {}) {
    abortActive();
    const runId = activeRunId;
    const localAbort = new AbortController();
    activeAbort = localAbort;
    const signal = localAbort.signal;

    const onExternalAbort = () => {
      if (activeRunId === runId) abortActive();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        abortActive();
        return Promise.reject(externalSignal.reason ?? new DOMException('Cancelled', 'AbortError'));
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    return new Promise((resolve, reject) => {
      const worker = createWorker();
      activeWorker = worker;

      const cleanup = () => {
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        signal.removeEventListener('abort', handleAbort);
        if (activeWorker === worker) activeWorker = null;
        worker.terminate();
      };

      const handleAbort = () => {
        cleanup();
        reject(new DOMException('Cancelled', 'AbortError'));
      };
      signal.addEventListener('abort', handleAbort, { once: true });

      worker.onmessage = (event) => {
        const msg = event.data;
        if (!isCurrent(runId, signal)) {
          cleanup();
          return;
        }
        if (msg.type === 'progress') {
          onProgress?.(msg);
          return;
        }
        if (msg.type === 'done') {
          cleanup();
          resolve({
            runId,
            signal,
            isCurrent: () => isCurrent(runId, signal),
            result: msg.result,
          });
          return;
        }
        if (msg.type === 'error') {
          cleanup();
          reject(new Error(msg.message || 'Worker error'));
        }
      };

      worker.onerror = (event) => {
        cleanup();
        reject(new Error(event.message || 'Worker crashed'));
      };

      worker.postMessage(payload);
    });
  }

  function setStatus(progress, text) {
    if (typeof progress?.setText === 'function') {
      progress.setText(text);
    } else if (onStatus) {
      onStatus(text);
    }
  }

  return {
    get activeRunId() {
      return activeRunId;
    },
    abortActive,
    announceFiles,
    isCurrent,
    startWorkerRun,
    setStatus,
    log: (msg, level) => onLog?.(msg, level),
  };
}
