/**
 * Shared run-ownership and worker lifecycle controller for browser webapps.
 *
 * Guarantees:
 * 1. `beginRun(externalSignal)` allocates a monotonic ownership generation synchronously
 *    BEFORE any await, superseding any earlier in-flight run.
 * 2. `cancelActive()` aborts the current run WITHOUT advancing the generation so the
 *    cancelled run keeps ownership (`isOwner() === true`) to reset progress & re-enable UI.
 * 3. `supersedeActive()` advances the generation AND aborts the old run so the old run's
 *    `catch`/`finally` (`isOwner() === false`) NEVER clobbers a newer run or newly loaded file.
 * 4. External `AbortSignal` stays wired for the entire run lifetime until `run.dispose()`.
 * 5. Committed files emit `nd-files` on the classified input for Undo.
 *
 * Supports both ephemeral per-run workers (`persistentWorker: false`) and persistent warm
 * workers (`persistentWorker: true`) that stay alive across completed and caught non-fatal
 * error runs (e.g. Pyodide or cached OMOP bundles).
 */
export function createRunController({
  createWorker,
  fileInput,
  persistentWorker = false,
  onStatus,
  onLog,
} = {}) {
  let activeRunId = 0;
  let worker = null;
  let workerBusy = false;
  let workerHasBundle = false;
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
    workerHasBundle = false;
    activeHandler = null;
  }

  /** Cancel the active run without transferring ownership (used by the footer × button). */
  function cancelActive() {
    if (!persistentWorker || workerBusy) {
      terminateWorker();
    }
    if (activeAbort) {
      const controller = activeAbort;
      activeAbort = null;
      controller.abort();
    }
  }

  /** Supersede any active run by advancing ownership; preserves an idle persistent worker. */
  function supersedeActive() {
    activeRunId += 1;
    cancelActive();
  }

  /** Permanently tear down any worker (idle or busy) and abort any active run. */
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
    const { signal } = localAbort;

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

    function executeWorker(payload, { onProgress, cachesBundle = false, resetOnError = false } = {}) {
      if (!isActive()) {
        return Promise.reject(new DOMException('Cancelled', 'AbortError'));
      }
      return new Promise((resolve, reject) => {
        if (!persistentWorker || worker === null) {
          worker = createWorker();
          workerHasBundle = false;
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
          if (!persistentWorker) {
            if (worker === currentWorker) worker = null;
            currentWorker.terminate();
          }
        };

        const dropWorker = () => {
          signal.removeEventListener('abort', handleAbort);
          if (worker === currentWorker) {
            terminateWorker();
          } else {
            if (activeHandler === handleMessage) {
              activeHandler = null;
              workerBusy = false;
            }
            currentWorker.onmessage = null;
            currentWorker.onerror = null;
            currentWorker.terminate();
          }
        };

        const handleAbort = () => {
          if (settled) return;
          settled = true;
          if (!persistentWorker || (worker === currentWorker && workerBusy)) {
            dropWorker();
          } else {
            detach();
          }
          reject(new DOMException('Cancelled', 'AbortError'));
        };

        const handleMessage = (event) => {
          if (settled) return;
          const msg = event?.data;
          if (!msg) return;
          if (persistentWorker ? msg.id !== runId : (msg.id !== undefined && msg.id !== runId)) return;
          if (!isActive()) {
            settled = true;
            dropWorker();
            return;
          }
          if (msg.type === 'progress') {
            onProgress?.(msg);
            return;
          }
          if (msg.type === 'done') {
            settled = true;
            if (cachesBundle && persistentWorker) workerHasBundle = true;
            detach();
            resolve(msg.result);
            return;
          }
          if (msg.type === 'error') {
            settled = true;
            if (!persistentWorker || msg.fatal || resetOnError) {
              dropWorker();
            } else {
              detach();
            }
            reject(new Error(msg.message || 'Worker error'));
          }
        };

        const handleError = (event) => {
          if (settled) return;
          settled = true;
          dropWorker();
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
            if (!persistentWorker) dropWorker();
            else detach();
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

  // A download owns the footer just like an analysis. A newer upload or run
  // invalidates its token before a late response can replace the current files.
  function exampleLoader({ progress, runButton, hasInput, applyFiles }) {
    return async (example, { fetchFiles, assertCurrent, signal }) => {
      const run = beginRun(signal);
      runButton.disabled = true;
      progress.begin(`Loading ${example.label}…`);
      try {
        const files = await fetchFiles();
        assertCurrent();
        run.signal.throwIfAborted();
        if (!files.length) throw new Error('Example returned no files');
        applyFiles(files, example);
      } catch (error) {
        if (run.isOwner()) progress.end(run.signal.aborted ? 'Cancelled' : error.message, { success: false });
        throw error;
      } finally {
        run.dispose();
        if (run.isOwner()) runButton.disabled = !hasInput();
      }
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
    get isRunning() {
      return Boolean(activeAbort);
    },
    get isWorkerBusy() {
      return workerBusy;
    },
    get hasCachedBundle() {
      return Boolean(worker && workerHasBundle);
    },
    cancelActive,
    supersedeActive,
    abortActive: supersedeActive,
    resetWorker: terminateWorker,
    destroy,
    announceFiles,
    beginRun,
    exampleLoader,
    setStatus,
    log: (msg, level) => onLog?.(msg, level),
  };
}

/**
 * Shared cross-app handoff action controller.
 * Renders secondary `.nd-btn` buttons inside `#outputSection` when outputs are ready,
 * guards against concurrent handoffs and overlapping analysis runs, cancels cleanly on
 * footer × / file replacement / persisted pre-commit `pagehide`, and restores cleanly
 * if the browser returns from bfcache (`pageshow`).
 */
export function createHandoffActions({
  container,
  source,
  actions = [],
  sendHandoff,
  progress,
  onStatus,
  runButton,
  isAnalysisRunning,
} = {}) {
  let activeController = null;
  let committed = false;
  let savedRunDisabled = null;
  let externalBusy = false;
  let activePageShow = null;

  function isBusy() {
    return Boolean(activeController || externalBusy || isAnalysisRunning?.());
  }

  function syncButtonStates() {
    if (!container) return;
    const disabled = isBusy();
    for (const btn of container.querySelectorAll('button[data-handoff-target]')) {
      btn.disabled = disabled;
    }
  }

  function restoreRunButton() {
    if (runButton && savedRunDisabled !== null) {
      const prev = savedRunDisabled;
      savedRunDisabled = null;
      if (!externalBusy && !isAnalysisRunning?.()) {
        runButton.disabled = prev;
      }
    }
  }

  function clearPageShow() {
    if (activePageShow && typeof globalThis.window?.removeEventListener === 'function') {
      globalThis.window.removeEventListener('pageshow', activePageShow);
    }
    activePageShow = null;
  }

  function setBusy(busy) {
    externalBusy = Boolean(busy);
    if (externalBusy && activeController && !committed) {
      cancel({ resetProgress: false });
    }
    syncButtonStates();
  }

  function cancel({ resetProgress = false } = {}) {
    if (!activeController) return false;
    clearPageShow();
    const controller = activeController;
    const wasCommitted = committed;
    activeController = null;
    committed = false;
    restoreRunButton();
    syncButtonStates();
    if (!wasCommitted) {
      controller.abort();
    }
    if (resetProgress) {
      progress?.reset?.('Ready');
    }
    return true;
  }

  function onPageHide(event) {
    if (event?.persisted) {
      if (activeController && !committed) {
        cancel({ resetProgress: true });
      }
      return;
    }
    cancel({ resetProgress: false });
  }

  async function trigger(action) {
    if (isBusy() || typeof sendHandoff !== 'function') return;
    const files = (action.getFiles?.() || []).filter(Boolean);
    if (!files.length) return;
    const controller = new AbortController();
    activeController = controller;
    committed = false;
    if (runButton) {
      savedRunDisabled = Boolean(runButton.disabled);
      runButton.disabled = true;
    }
    syncButtonStates();
    const targetTitle = action.targetTitle || action.target;
    progress?.begin?.(`Opening in ${targetTitle}…`);
    try {
      await sendHandoff({
        target: action.target,
        source,
        files,
        signal: controller.signal,
      });
      if (activeController !== controller || controller.signal.aborted) return;
      committed = true;
      progress?.setCancellable?.(false);
      clearPageShow();
      if (typeof globalThis.window?.addEventListener === 'function') {
        activePageShow = (event) => {
          if (!event.persisted || activeController !== controller) return;
          activeController = null;
          committed = false;
          clearPageShow();
          restoreRunButton();
          syncButtonStates();
          progress?.end?.(`Sent to ${targetTitle}`);
        };
        globalThis.window.addEventListener('pageshow', activePageShow, { once: true });
      }
    } catch (error) {
      const wasActive = activeController === controller;
      if (wasActive) {
        activeController = null;
        committed = false;
        clearPageShow();
        restoreRunButton();
        syncButtonStates();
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
    const disabled = isBusy();
    for (const action of available) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'nd-btn nd-btn-secondary nd-btn-sm nd-btn-block';
      btn.dataset.handoffTarget = action.target;
      btn.textContent = typeof action.label === 'function' ? action.label() : action.label;
      btn.disabled = disabled;
      btn.addEventListener('click', () => {
        void trigger(action);
      });
      container.append(btn);
    }
    container.hidden = false;
  }

  return {
    render,
    setBusy,
    cancel,
    onPageHide,
    destroy: () => cancel({ resetProgress: false }),
    get isSending() {
      return Boolean(activeController);
    },
  };
}
