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

/**
 * Shared cross-app handoff action controller for genomics webapps.
 * Renders secondary `.nd-btn` buttons inside `#outputSection` when outputs are ready,
 * guards against concurrent handoffs, cancels cleanly on file replacement or `pagehide`,
 * and restores cleanly if the browser returns from bfcache (`pageshow`).
 */
export function createHandoffActions({
  container,
  source,
  actions = [],
  sendHandoff,
  progress,
  onStatus,
} = {}) {
  let activeController = null;
  let activePageShow = null;

  function setDisabled(disabled) {
    if (!container) return;
    for (const btn of container.querySelectorAll('button[data-handoff-target]')) {
      btn.disabled = disabled;
    }
  }

  function clearPageShow() {
    if (activePageShow && typeof globalThis.window?.removeEventListener === 'function') {
      globalThis.window.removeEventListener('pageshow', activePageShow);
    }
    activePageShow = null;
  }

  function cancel() {
    clearPageShow();
    if (activeController) {
      const controller = activeController;
      activeController = null;
      controller.abort();
      setDisabled(false);
    }
  }

  async function trigger(action) {
    if (activeController || typeof sendHandoff !== 'function') return;
    const files = (action.getFiles?.() || []).filter(Boolean);
    if (!files.length) return;
    const controller = new AbortController();
    activeController = controller;
    setDisabled(true);
    const targetTitle = action.targetTitle || action.target;
    progress?.begin?.(`Opening in ${targetTitle}…`);
    try {
      await sendHandoff({
        target: action.target,
        source,
        files,
        signal: controller.signal,
      });
      progress?.setCancellable?.(false);
      clearPageShow();
      if (typeof globalThis.window?.addEventListener === 'function') {
        activePageShow = (event) => {
          if (!event.persisted || activeController !== controller) return;
          activeController = null;
          clearPageShow();
          setDisabled(false);
          progress?.end?.(`Sent to ${targetTitle}`);
        };
        globalThis.window.addEventListener('pageshow', activePageShow, { once: true });
      }
    } catch (error) {
      const wasActive = activeController === controller;
      if (wasActive) {
        activeController = null;
        clearPageShow();
        setDisabled(false);
      }
      if (error?.name === 'AbortError') {
        if (wasActive) progress?.reset?.('Ready');
        return;
      }
      if (wasActive) {
        progress?.reset?.('Ready');
        onStatus?.(error?.message || String(error), true, 'analysis');
      }
    }
  }

  function render() {
    if (!container) return;
    const doc = container.ownerDocument || globalThis.document;
    const available = actions.filter((action) => (action.getFiles?.() || []).filter(Boolean).length > 0);
    container.replaceChildren();
    if (!available.length) {
      container.hidden = true;
      return;
    }
    const label = doc.createElement('span');
    label.className = 'nd-label';
    label.textContent = 'Continue in';
    container.append(label);
    for (const action of available) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'nd-btn nd-btn-secondary nd-btn-sm nd-btn-block';
      btn.dataset.handoffTarget = action.target;
      btn.textContent = action.label;
      btn.disabled = Boolean(activeController);
      btn.addEventListener('click', () => {
        void trigger(action);
      });
      container.append(btn);
    }
    container.hidden = false;
  }

  return {
    render,
    cancel,
    destroy: cancel,
    get isSending() {
      return Boolean(activeController);
    },
  };
}
