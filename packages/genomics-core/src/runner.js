/**
 * Shared run-ownership and worker lifecycle controller for genomics webapps.
 * Guarantees that:
 * 1. `beginRun(externalSignal)` allocates a monotonic ownership generation synchronously
 *    BEFORE any await, superseding any earlier in-flight run.
 * 2. `cancelActive()` aborts the current run WITHOUT advancing the generation so the
 *    cancelled run keeps ownership (`isOwner() === true`) to reset progress & re-enable UI.
 * 3. `supersedeActive()` advances the generation AND aborts the old run so the old run's
 *    `catch`/`finally` (`isOwner() === false`) NEVER clobbers a newer run or newly loaded file.
 * 4. External `AbortSignal` stays wired for the entire run lifetime (including PNG export)
 *    until `run.dispose()` is called in `finally`.
 * 5. Committed files (including examples) emit `nd-files` on the classified input for Undo.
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

  /** Cancel the active run without transferring ownership (used by the footer × button). */
  function cancelActive() {
    terminateWorker();
    if (activeAbort) {
      const controller = activeAbort;
      activeAbort = null;
      controller.abort();
    }
  }

  /** Supersede any active run by advancing the generation (used when inputs change or a new run starts). */
  function supersedeActive() {
    activeRunId += 1;
    cancelActive();
  }

  function announceFiles(files) {
    if (!fileInput || typeof CustomEvent !== 'function') return;
    fileInput.dispatchEvent(new CustomEvent('nd-files', {
      detail: { files: Array.isArray(files) ? files : files ? [files] : [] },
      bubbles: true,
    }));
  }

  /**
   * Synchronously allocate a run ownership token and link any external AbortSignal
   * across the entire async lifecycle (worker + artifact/PNG generation).
   */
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
        const worker = createWorker();
        activeWorker = worker;

        const cleanupWorker = () => {
          signal.removeEventListener('abort', handleAbort);
          if (activeWorker === worker) activeWorker = null;
          worker.terminate();
        };

        const handleAbort = () => {
          cleanupWorker();
          reject(new DOMException('Cancelled', 'AbortError'));
        };
        signal.addEventListener('abort', handleAbort, { once: true });

        worker.onmessage = (event) => {
          const msg = event.data;
          if (!isActive()) {
            cleanupWorker();
            return;
          }
          if (msg.type === 'progress') {
            onProgress?.(msg);
            return;
          }
          if (msg.type === 'done') {
            cleanupWorker();
            resolve(msg.result);
            return;
          }
          if (msg.type === 'error') {
            cleanupWorker();
            reject(new Error(msg.message || 'Worker error'));
          }
        };

        worker.onerror = (event) => {
          cleanupWorker();
          reject(new Error(event.message || 'Worker crashed'));
        };

        worker.postMessage({ ...payload, id: runId });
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
    cancelActive,
    supersedeActive,
    abortActive: supersedeActive,
    announceFiles,
    beginRun,
    setStatus,
    log: (msg, level) => onLog?.(msg, level),
  };
}
