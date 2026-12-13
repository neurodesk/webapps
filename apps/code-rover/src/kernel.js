export class Notebook {
  worker = null;

  run(mission, code, signal, onRunning, stdin = mission.stdin || '') {
    signal.throwIfAborted();
    const worker = this.worker ??= new Worker(new URL('./kernel.worker.js', import.meta.url), { type: 'module' });
    return new Promise((resolve, reject) => {
      const finish = (result, error) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        worker.onmessage = worker.onerror = null;
        if (error) {
          this.dispose();
          reject(error);
        } else resolve(result);
      };
      const abort = () => finish(null, signal.reason);
      let timer = setTimeout(() => finish(null, new Error('Python took too long to start. Try running again.')), 90000);
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = event => finish(null, new Error(event.message || 'Python could not start.'));
      worker.onmessage = ({ data }) => {
        if (data.type === 'running') {
          onRunning();
          clearTimeout(timer);
          timer = setTimeout(() => finish(null, new Error('Time limit reached. Check that your loop can finish.')), 12000);
        }
        if (data.type === 'result') finish(data.output);
        if (data.type === 'failure') finish(null, new Error(data.message));
      };
      const imports = ['numpy', 'matplotlib'].filter(name => code.includes(name) || mission.imports?.includes(name));
      worker.postMessage({
        indexUrl: new URL('kernel/', document.baseURI).href,
        code, imports, stdin, setup: mission.setup, position: mission.position,
        checks: mission.checks.map(([, expression]) => expression),
      });
    });
  }

  dispose() {
    this.worker?.terminate();
    this.worker = null;
  }
}
