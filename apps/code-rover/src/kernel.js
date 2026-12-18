export function metered(link) {
  return !!link && (!!link.saveData || ['slow-2g', '2g'].includes(link.effectiveType));
}
let pausedForPaper = false;
export function holdRuns(value) {
  pausedForPaper = Boolean(value);
}
export class Notebook {
  worker = null;
  prepared = new Set();
  booted = false;

  readyFor(imports = []) {
    return this.booted && !!this.worker && imports.every((name) => this.prepared.has(name));
  }

  // Prepare only the interpreter and packages. Never execute a draft on join.
  async prepare(imports = []) {
    // Reconnects share a pending cold start, including its failure. A Worker
    // handle alone tells us nothing about interpreter or package readiness.
    const failed = 'Start Python with Run when you’re ready.';
    while (this.warming || this.running) {
      if (this.warming) {
        const message = await this.warming;
        if (message !== 'Python ready') return message;
      } else {
        try {
          await this.running;
        } catch {
          return failed;
        }
      }
    }
    if (this.readyFor(imports)) return 'Python ready';
    const controller = (this.preparer = new AbortController());
    this.warming = Promise.resolve()
      .then(() => this.request({ imports, checks: [] }, '', controller.signal, null, '', true))
      .then(
        () => 'Python ready',
        () => failed,
      )
      .finally(() => {
        this.preparer = this.warming = null;
      });
    return this.warming;
  }

  async run(mission, code, signal, onRunning, stdin = mission.stdin || '', trace = false) {
    // Never replace the worker callbacks of a preload that is still in flight.
    while (this.warming) {
      signal.throwIfAborted();
      const stop = () => this.preparer?.abort();
      signal.addEventListener('abort', stop, { once: true });
      await this.warming;
      signal.removeEventListener('abort', stop);
    }
    if (this.running) throw new Error('Wait for the current Python run or stop it first.');
    this.running = this.execute(mission, code, signal, onRunning, stdin, trace);
    try {
      return await this.running;
    } finally {
      this.running = null;
    }
  }

  async execute(mission, code, signal, onRunning, stdin, trace) {
    try {
      return await this.request(mission, code, signal, onRunning, stdin, false, trace);
    } catch (error) {
      // Only a confirmed package/interpreter failure before any cell began.
      // Never replay input after a timeout, user exception, stop or execution.
      if (!error.beforeExecution || signal.aborted) throw error;
      return this.request(mission, code, signal, onRunning, stdin, false, trace);
    }
  }

  request(mission, code, signal, onRunning, stdin, preload, trace = false) {
    signal.throwIfAborted();
    if (!preload && pausedForPaper)
      throw new Error(
        'Python is paused for the classroom paper exercise. Wait for the reveal or leave the room.',
      );
    if (this.worker?.onmessage) throw new Error('Wait for the current Python run or stop it first.');
    const worker = (this.worker ??= new Worker(new URL('./kernel.worker.js', import.meta.url), {
      type: 'module',
    }));
    return new Promise((resolve, reject) => {
      const finish = (result, error) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        worker.onmessage = worker.onerror = null;
        if (error) {
          this.dispose();
          reject(error);
        } else {
          this.booted = true;
          for (const name of imports) this.prepared.add(name);
          resolve(result);
        }
      };
      const abort = () => finish(null, signal.reason);
      let timer = setTimeout(
        () => finish(null, new Error('Python took too long to start. Try running again.')),
        90000,
      );
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = (event) => finish(null, new Error(event.message || 'Python could not start.'));
      let began = false;
      worker.onmessage = ({ data }) => {
        if (data.type === 'startupError')
          finish(null, Object.assign(new Error(data.message), { beforeExecution: !began }));
        if (data.type === 'running') {
          began = true;
          onRunning();
          clearTimeout(timer);
          // A project rebuilds up to four cells and their checks in a fresh
          // interpreter, including first-use plotting and PNG rendering.
          const limit = mission.cells?.length > 1 || imports.includes('matplotlib') ? 25000 : 12000;
          timer = setTimeout(
            () => finish(null, new Error('Time limit reached. Check that your loop can finish.')),
            limit,
          );
        }
        if (data.type === 'result') finish(data.output);
        if (data.type === 'failure') finish(null, new Error(data.message));
      };
      const imports = ['numpy', 'matplotlib'].filter(
        (name) => code.includes(name) || mission.imports?.includes(name),
      );
      worker.postMessage({
        indexUrl: new URL('kernel/', document.baseURI).href,
        preload,
        trace,
        code,
        imports,
        stdin,
        cells: mission.cells,
        setup: mission.setup,
        position: mission.position,
        telemetry: mission.telemetry,
        checks: mission.checks.map(([, expression]) => expression),
      });
    });
  }

  dispose() {
    this.preparer?.abort();
    this.booted = false;
    this.prepared.clear();
    this.worker?.terminate();
    this.worker = null;
  }
}
