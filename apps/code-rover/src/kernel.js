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
  generation = 0;
  startPhase = '';
  lastStartup = '';


  readyFor(imports = []) {
    return this.booted && !!this.worker && imports.every((name) => this.prepared.has(name));
  }

  // Prepare only the interpreter and packages. Never execute a draft on join.
  async prepare(imports = []) {
    // Reconnects share a pending cold start, including its failure. A Worker
    // handle alone tells us nothing about interpreter or package readiness.
    const generation = this.generation;
    const failed = 'Start Python with Run when you’re ready.';
    while (this.warming || this.running) {
      if (this.warming) {
        const message = await this.warming;
        if (message !== 'Python ready') return message;
      } else {
        try {
          await this.running;
        } catch (error) {
          return error?.name === 'AbortError' ? 'Stopped' : failed;
        }
      }
      if (generation !== this.generation) return 'Stopped';
    }
    if (this.readyFor(imports)) return 'Python ready';
    const controller = (this.preparer = new AbortController());
    this.warming = Promise.resolve()
      .then(async () => {
        const load=()=>this.request({imports,checks:[]},'',controller.signal,null,'',true);
        try{
          return await load();
        }catch(error){
          // Only a transient download during preparation. No cell has been sent.
          if(!error.beforeExecution||controller.signal.aborted||generation!==this.generation||
            !/failed to fetch|networkerror|network request failed|load failed/i.test(error.message)||
            globalThis.navigator?.onLine===false||metered(globalThis.navigator?.connection))throw error;
          return load();
        }
      })
      .then(
        () => 'Python ready',
        (error) => (controller.signal.aborted || error?.name === 'AbortError' ? 'Stopped' : failed),
      )
      .finally(() => {
        if (this.preparer === controller) this.preparer = this.warming = null;
      });
    return this.warming;
  }

  async run(mission, code, signal, onRunning, stdin = mission.stdin || '', trace = false) {
    // Never replace the worker callbacks of a preload that is still in flight.
    const generation = this.generation;
    while (this.warming) {
      signal.throwIfAborted();
      const controller = this.preparer;
      const stop = () => controller?.abort();
      signal.addEventListener('abort', stop, { once: true });
      await this.warming;
      signal.removeEventListener('abort', stop);
      if (generation !== this.generation) throw new DOMException('Stopped', 'AbortError');
    }
    signal.throwIfAborted();
    if (this.running) throw new Error('Wait for the current Python run or stop it first.');
    const request = (this.running = this.execute(mission, code, signal, onRunning, stdin, trace));
    try {
      return await request;
    } finally {
      if (this.running === request) this.running = null;
    }
  }

  async execute(mission, code, signal, onRunning, stdin, trace) {
    const generation = this.generation;
    try {
      return await this.request(mission, code, signal, onRunning, stdin, false, trace);
    } catch (error) {
      // Only a confirmed package/interpreter failure before any cell began.
      // Never replay input after a timeout, user exception, stop or execution.
      if (this.generation !== generation) throw new DOMException('Stopped', 'AbortError');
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
      const cancel = (this.cancelActive = () => finish(null, new DOMException('Stopped', 'AbortError')));
      const finish = (result, error) => {
        if (this.cancelActive !== cancel) return;
        this.cancelActive = null;
        clearTimeout(timer);
        this.lastStartup=error&&error.name!=='AbortError'&&!began?this.startPhase:'';
        this.startPhase='';
        signal.removeEventListener('abort', abort);
        worker.onmessage = worker.onerror = null;
        if (error) {
          this.dropWorker();
          reject(error);
        } else {
          this.booted = true;
          for (const name of imports) this.prepared.add(name);
          resolve(result);
        }
      };
      const abort = () => {
        if (this.cancelActive !== cancel) return;
        if (this.preparer?.signal === signal) this.preparer = this.warming = null;
        if (!preload) this.running = null;
        finish(null, signal.reason);
      };
      const start=Date.now();
      this.startPhase=this.booted?'preparing the workspace':'opening the Python worker';
      this.lastStartup='';
      const timeout=()=>finish(null,new Error('Python took too long to start while '+this.startPhase+'. Your draft is unchanged. Retry or use the paper exercise.'));
      let timer=setTimeout(timeout,90000);
      let stage=-1;
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = (event) => finish(null, new Error(event.message || 'Python could not start.'));
      let began = false;
      worker.onmessage = ({ data }) => {
        if (this.cancelActive !== cancel) return;
        if (!began && data.type==='bootStage') {
          const at=['interpreter','packages','workspace'].indexOf(data.stage);
          if(at<=stage)return;
          stage=at;
          this.startPhase=['loading Python and its initial packages','checking extra packages','preparing the workspace'][at];
          // A slow interpreter can leave almost no time for a second load.
          // Allow 30s for a real transition, bounded to 120s overall.
          const elapsed=Date.now()-start;
          if(at>0 && elapsed>60000){
            clearTimeout(timer);
            timer=setTimeout(timeout,Math.max(0,Math.min(30000,120000-elapsed)));
          }
          return;
        }
        if (data.type === 'startupError')
          finish(null, Object.assign(new Error(data.message), { beforeExecution: !began }));
        if (data.type === 'running') {
          began = true;
          this.startPhase='';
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
      try {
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
          printedOnly: mission.printedOnly,
          checks: mission.checks.map(([, expression]) => expression),
        });
      } catch (error) {
        finish(null, error);
      }
    });
  }

  dispose() {
    this.generation++;
    this.preparer?.abort();
    this.cancelActive?.();
    this.preparer = this.warming = this.running = null;
    this.dropWorker();
  }

  dropWorker() {
    this.booted = false;
    this.prepared.clear();
    this.worker?.terminate();
    this.worker = null;
  }
}
