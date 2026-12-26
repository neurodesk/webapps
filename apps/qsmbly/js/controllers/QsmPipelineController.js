/**
 * QsmPipelineController
 *
 * Handles worker lifecycle, pipeline execution, and result caching.
 */

import { WorkerSession } from '@neurodesk/webapp-components/worker';

/**
 * Format a concise status-bar failure message containing the first sentence
 * of `message` (without splitting decimal numbers like "2.7000 mm").
 */
export function formatFailureStatus(message, prefix = 'Failed') {
  const raw = String(message ?? '').trim();
  if (!raw) return prefix;
  const firstLine = raw.split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  const cleaned = firstLine.replace(/^(?:Error|Failed):\s*/i, '').trim();
  if (!cleaned) return prefix;
  let sentence = cleaned;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 === cleaned.length || /\s/.test(cleaned[i + 1]))) {
      sentence = cleaned.slice(0, i + 1);
      break;
    }
  }
  if (sentence.length > 180) sentence = `${sentence.slice(0, 177).trimEnd()}…`;
  return `${prefix}: ${sentence}`;
}

export class QsmPipelineController {
  // Generous: the first load fetches and compiles several MB of WASM, possibly on a slow link.
  static INIT_TIMEOUT_MS = 120000;

  constructor(options) {
    // Callbacks
    this.updateOutput = options.updateOutput || (() => {});
    this.setProgress = options.setProgress || (() => {});
    this.onStageData = options.onStageData || (() => {});
    this.onPipelineComplete = options.onPipelineComplete || (() => {});
    this.onPipelineError = options.onPipelineError || (() => {});
    // Called when a job starts, before the worker is ready, so the UI can offer Cancel at once.
    this.onJobStart = options.onJobStart || (() => {});
    this.config = options.config;
    // How long `initialize()` waits for the worker's 'initialized' reply before giving up.
    this.initTimeoutMs = options.initTimeoutMs ?? QsmPipelineController.INIT_TIMEOUT_MS;

    // Worker state
    this.workerSession = null;
    this.workerReady = false;
    this.workerInitializing = false;
    // The QSMxT and QSM.rs versions the loaded WASM bundle reports (set on 'initialized').
    this.buildVersions = null;
    // Shared by concurrent `initialize()` callers; `_initSettle` settles it (see `_settleInit`).
    this.initPromise = null;
    this._initSettle = null;

    // Pipeline state
    this.pipelineRunning = false;
    // Callbacks to run when `cancel()` terminates the worker. Cancelling is a hard
    // `worker.terminate()` — nothing comes back from the worker afterwards — so any job waiting
    // on a worker message has to be settled from here or it hangs forever. See `onCancel`.
    this.cancelHandlers = new Set();
    this.results = {};
    this.stageOrder = [];
    // Settings of the last QSM run, reported by the automation contract.
    this.lastRunSettings = null;
  }

  // ==================== State Accessors ====================

  isReady() {
    return this.workerReady;
  }

  isRunning() {
    return this.pipelineRunning;
  }

  /**
   * Register a callback to run if the worker is cancelled, for jobs that await a worker
   * message. `cancel()` terminates the worker, so the reply never arrives and the job's promise
   * would never settle — the callback is its chance to settle and clean up.
   *
   * @param {Function} fn
   * @returns {Function} unregister — call it when the job finishes normally
   */
  onCancel(fn) {
    this.cancelHandlers.add(fn);
    return () => this.cancelHandlers.delete(fn);
  }

  beginCancellableJob(onCancel) {
    this.pipelineRunning = true;
    const unregister = this.onCancel(onCancel);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unregister();
      this.pipelineRunning = false;
    };
  }

  getResult(stage) {
    return this.results[stage] || null;
  }

  getResults() {
    return this.results;
  }

  getStageOrder() {
    return this.stageOrder;
  }

  getLastRunSettings() {
    return this.lastRunSettings;
  }

  // ==================== Worker Management ====================

  _setupWorker() {
    if (this.workerSession) return;
    this.workerSession = new WorkerSession({
      createWorker: () => new Worker('js/qsm-worker-pure.js', { type: 'module' }),
      onError: (workerMessage, event) => {
        console.error('Worker error:', event);
        // A worker script that fails to load reports an ErrorEvent with no message.
        if (this.workerInitializing) {
          const message = event?.message || (workerMessage && workerMessage !== 'Worker error' ? workerMessage : 'the worker script failed to load');
          this._failInit(new Error(`Worker error: ${message}`));
          return;
        }
        const message = event?.message || (workerMessage && workerMessage !== 'Worker error'
          ? workerMessage
          : 'the processing worker stopped unexpectedly (often low device memory)');
        this._settleWorkerWaiters(message);
        if (this.workerSession) {
          this.workerSession.terminate();
          this.workerSession = null;
          this.workerReady = false;
        }
        this.updateOutput(`Worker error: ${message}`);
        this._handleError(message);
      },
    });
    this.workerSession.subscribe((message) => {
      const { type, ...data } = message;

      switch (type) {
        case 'progress':
          this.setProgress(data.value, data.text);
          break;

        case 'log':
          this.updateOutput(data.message);
          break;

        case 'error':
          // An error during init means the WASM failed to load: fail the init, not a run.
          if (this.workerInitializing) {
            this._failInit(new Error(data.message));
          } else {
            this._settleWorkerWaiters(data.message);
            if (data.fatal) {
              this.workerSession.terminate();
              this.workerSession = null;
              this.workerReady = false;
            }
            this._handleError(data.message);
          }
          break;

        case 'initialized':
          this.workerReady = true;
          // { qsm_rs, qsmxt }: { version, commit, repository } each, from the loaded bundle.
          this.buildVersions = data.versions || null;
          this._settleInit(null);
          // Fetch default pipeline config from qsmxt-engine WASM
          this.send('getDefaultConfig');
          break;

        case 'defaultConfig':
          try {
            this.defaultPipelineConfig = JSON.parse(data.result);
            import('../modules/ConfigBridge.js').then(m => m.setDefaultsFromConfig(this.defaultPipelineConfig));
            // Enable export buttons now that WASM config is available
            const cmdBtn = document.getElementById('exportCommand');
            const methodsBtn = document.getElementById('exportMethods');
            if (cmdBtn) cmdBtn.disabled = false;
            if (methodsBtn) methodsBtn.disabled = false;
          } catch (e) {
            console.warn('Failed to parse default config:', e);
          }
          break;

        case 'complete':
          this._handleComplete();
          break;

        case 'stageData':
          this._handleStageData(data);
          break;
      }
    });
    this.workerSession.start();
  }

  /** Settle the pending init promise (resolve when `error` is null) and clear init state. */
  _settleInit(error) {
    const settle = this._initSettle;
    this._initSettle = null;
    this.initPromise = null;
    this.workerInitializing = false;
    if (!settle) return;
    clearTimeout(settle.timer);
    if (error) settle.reject(error);
    else settle.resolve();
  }

  /**
   * Fail initialization: discard the worker, whose WASM state is unknown, so the next
   * `initialize()` starts from a fresh one, then reject everyone waiting on this attempt.
   */
  _failInit(error) {
    if (this.workerSession) {
      this.workerSession.terminate();
      this.workerSession = null;
    }
    this.workerReady = false;
    this.setProgress(0, formatFailureStatus(error?.message || error));
    this._settleInit(error);
  }

  _handleError(message) {
    this.updateOutput(`Error: ${message}`);
    this.setProgress(0, formatFailureStatus(message));
    this.pipelineRunning = false;
    this.onPipelineError(message);
  }

  _handleComplete() {
    this.updateOutput("Pipeline completed successfully!");
    this.pipelineRunning = false;
    this.onPipelineComplete();
  }

  _handleStageData(data) {
    if (this.pipelineRunning) {
      // Track stage order
      if (!this.stageOrder.includes(data.stage)) {
        this.stageOrder.push(data.stage);
      }

      // Cache result
      const blob = new Blob([data.data], { type: 'application/octet-stream' });
      const file = new File([blob], `${data.stage}.nii`, { type: 'application/octet-stream' });
      this.results[data.stage] = {
        file: file,
        path: `${data.stage}.nii`,
        description: data.description
      };

      // Notify callback
      this.onStageData(data);
    }
  }

  /**
   * Start the worker and load the WASM module, once. Concurrent callers share one attempt.
   * Rejects if the worker reports an error, fails to load, is cancelled, or does not reply
   * within `initTimeoutMs`; the failed worker is discarded, so calling again retries afresh.
   */
  async initialize() {
    this._setupWorker();

    // Already initialized
    if (this.workerReady) return;

    // Already initializing - just wait for it
    if (this.initPromise) return this.initPromise;

    // Start initialization
    this.workerInitializing = true;
    this.updateOutput("Loading WASM module...");

    this.initPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._failInit(new Error(
          `WASM module did not load within ${Math.round(this.initTimeoutMs / 1000)} s`));
      }, this.initTimeoutMs);
      this._initSettle = { resolve, reject, timer };
    });
    const promise = this.initPromise;

    this.send('init');

    return promise;
  }

  // ==================== Pipeline Execution ====================

  /**
   * @param {Object} pipelineConfig
   * @param {Transferable[]} [transfer] - buffers in pipelineConfig to move to the worker rather
   *   than copy; they are detached here, so pass only ones the caller no longer needs
   */
  async run(pipelineConfig, transfer = []) {
    const inputMode = pipelineConfig.inputMode || 'raw';
    const modeLabels = {
      raw: 'QSM Pipeline',
      totalField: 'Total Field Map Pipeline',
      localField: 'Local Field Map Pipeline'
    };
    this.lastRunSettings = JSON.parse(JSON.stringify(pipelineConfig.pipelineSettings ?? null));
    return this._start('run', pipelineConfig, `Starting ${modeLabels[inputMode] || 'Pipeline'}...`, transfer);
  }

  async runSWI(data, transfer = []) {
    return this._start('runSWI', data, 'Starting SWI pipeline...', transfer);
  }

  async runT2starR2star(data, transfer = []) {
    return this._start('runT2starR2star', data, 'Starting T2*/R2* mapping...', transfer);
  }

  /**
   * Post a job to the worker and mark the executor running; the worker answers with stageData
   * messages and a final 'complete' or 'error'. Resolves false if the worker could not start.
   */
  async _start(type, data, message, transfer) {
    // Running (and so cancellable) from the start: the first run may wait for the WASM to load.
    this.pipelineRunning = true;
    this.onJobStart();
    try {
      await this.initialize();
      this.updateOutput(message);
      this.send(type, data, transfer);
      return true;
    } catch (error) {
      // cancel() has already reset the state and reported it.
      if (!this.pipelineRunning) return false;
      this._handleError(error.message);
      console.error(error);
      return false;
    }
  }

  _settleWorkerWaiters(errorMessage) {
    for (const fn of [...this.cancelHandlers]) {
      try { fn(errorMessage); } catch (e) { console.warn('cancel handler failed:', e); }
    }
    this.cancelHandlers.clear();
  }

  cancel() {
    if (!this.pipelineRunning) return;

    this.updateOutput("Cancelling pipeline...");

    // Settle anything awaiting a worker message first: after `terminate()` no reply can arrive,
    // so these promises would otherwise hang and leave the UI stuck mid-run.
    this._settleWorkerWaiters();

    // Terminate the worker to stop all processing
    if (this.workerSession) {
      this.workerSession.terminate();
      this.workerSession = null;
      this.workerReady = false;
    }
    // A pending init can no longer complete; let its waiters fail rather than hang.
    if (this.workerInitializing) this._settleInit(new Error('Cancelled'));

    // Reset state
    this.pipelineRunning = false;
    this.setProgress(0, 'Cancelled');

    this.updateOutput("Pipeline cancelled. Worker will be reinitialized on next run.");
  }

  // ==================== Result Management ====================

  clearResults() {
    this.results = {};
    this.stageOrder = [];
  }

  // ==================== Worker Access (for mask controller and exports) ====================

  /**
   * Post a message to the worker. Buffers are copied unless listed in `transfer`, which
   * detaches them here: pass only ones the caller no longer needs.
   */
  send(type, data = {}, transfer = []) {
    this.workerSession?.send({ type, data }, transfer);
  }

  subscribe(listener) {
    return this.workerSession?.subscribe(listener) || (() => {});
  }

  getChannel() {
    return this.workerSession;
  }
}
