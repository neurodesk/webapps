/**
 * Persistent-worker run controller for Data Science webapps.
 * Keeps a single warm worker alive across completed and caught error runs so
 * Pyodide and imported scientific packages stay warm in memory.
 */
export function createTableRunController({ createWorker, fileInput } = {}) {
  let activeRunId = 0;
  let worker = null;
  let workerBusy = false;
  let activeAbort = null;
  let activeHandler = null;

  function terminateWorker() {
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      worker = null;
    }
    workerBusy = false;
    activeHandler = null;
  }

  /** Cancel the active run without advancing ownership (used by the footer × button). */
  function cancelActive() {
    if (workerBusy) terminateWorker();
    if (activeAbort) {
      const controller = activeAbort;
      activeAbort = null;
      controller.abort();
    }
  }

  /** Supersede any active run by advancing ownership; preserves an idle warm worker. */
  function supersedeActive() {
    activeRunId += 1;
    cancelActive();
  }

  /** Permanently tear down the worker (idle or busy) and abort any active run. */
  function destroy() {
    activeRunId += 1;
    terminateWorker();
    if (activeAbort) {
      const controller = activeAbort;
      activeAbort = null;
      controller.abort();
    }
  }

  function announceFiles(files, extra = {}) {
    if (!fileInput || typeof CustomEvent !== 'function') return;
    const list = Array.isArray(files) ? files : files ? [files] : [];
    fileInput.dispatchEvent(new CustomEvent('nd-files', {
      detail: { files: list, ...extra },
      bubbles: true,
    }));
  }

  function beginRun(externalSignal) {
    supersedeActive();
    const runId = activeRunId;
    const localAbort = new AbortController();
    activeAbort = localAbort;
    const signal = localAbort.signal;

    const onExternalAbort = () => {
      if (activeRunId === runId) cancelActive();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        cancelActive();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const isOwner = () => runId === activeRunId;
    const isActive = () => runId === activeRunId && !signal.aborted;

    function executeWorker(payload, { onProgress } = {}) {
      if (!isActive()) {
        return Promise.reject(new DOMException('Cancelled', 'AbortError'));
      }
      return new Promise((resolve, reject) => {
        if (worker === null) {
          worker = createWorker();
        }
        const currentWorker = worker;
        let settled = false;

        const detach = () => {
          signal.removeEventListener('abort', handleAbort);
          if (activeHandler === handleMessage) {
            activeHandler = null;
            workerBusy = false;
            if (worker === currentWorker) {
              currentWorker.onmessage = null;
              currentWorker.onerror = null;
            }
          }
        };

        const handleAbort = () => {
          if (settled) return;
          settled = true;
          if (worker === currentWorker && workerBusy) {
            terminateWorker();
          } else {
            detach();
          }
          reject(new DOMException('Cancelled', 'AbortError'));
        };

        const handleMessage = (event) => {
          if (settled) return;
          const msg = event?.data;
          if (!msg || msg.id !== runId || !isActive()) return;
          if (msg.type === 'progress') {
            onProgress?.(msg);
            return;
          }
          if (msg.type === 'done') {
            settled = true;
            detach();
            resolve(msg.result);
            return;
          }
          if (msg.type === 'error') {
            settled = true;
            if (msg.fatal && worker === currentWorker) {
              signal.removeEventListener('abort', handleAbort);
              terminateWorker();
            } else {
              detach();
            }
            reject(new Error(msg.message || 'Worker error'));
          }
        };

        const handleError = (event) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', handleAbort);
          if (worker === currentWorker) {
            terminateWorker();
          } else {
            detach();
          }
          reject(new Error(event?.message || 'Worker crashed'));
        };

        workerBusy = true;
        activeHandler = handleMessage;
        currentWorker.onmessage = handleMessage;
        currentWorker.onerror = handleError;
        signal.addEventListener('abort', handleAbort, { once: true });

        try {
          currentWorker.postMessage({ ...payload, id: runId });
        } catch (error) {
          if (!settled) {
            settled = true;
            detach();
            reject(error);
          }
        }
      });
    }

    function dispose() {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      if (activeAbort === localAbort) activeAbort = null;
    }

    return {
      runId,
      signal,
      isOwner,
      isActive,
      executeWorker,
      dispose,
    };
  }

  return {
    get activeRunId() {
      return activeRunId;
    },
    get isRunning() {
      return Boolean(activeAbort);
    },
    get isWorkerBusy() {
      return workerBusy;
    },
    cancelActive,
    supersedeActive,
    destroy,
    announceFiles,
    beginRun,
  };
}
