// The one Python interpreter of a lecture page, and the latest result of each
// block that was run. A result names the code and input that produced it.
import { metered, Notebook } from '../kernel.js';

export function createRunner({ progress, log, changed }) {
  const notebook = new Notebook();
  const results = new Map();
  let active;
  return {
    result: index => results.get(index),
    running: () => active?.index,
    // Fetch Python while the class is still reading the first slide.
    warm() {
      if (!metered(globalThis.navigator?.connection)) notebook.prepare();
    },
    stop() {
      active?.job.abort();
    },
    // Resolves to true when the program ran, whether or not it raised.
    async run(index, code, stdin) {
      if (active) return false;
      const job = new AbortController();
      active = { index, job };
      results.delete(index);
      changed();
      progress.begin(notebook.booted ? 'Running Python…' : 'Starting Python. The first run takes a moment…');
      try {
        const result = await notebook.run({ checks: [], printedOnly: true }, code, job.signal, () => progress.setIndeterminate('Running Python…'), stdin);
        results.set(index, { ...result, code, stdin });
        if (result.error) log.log(result.traceback || result.error, 'error');
        progress.end(result.error ? 'Python raised an error' : 'Finished', { success: !result.error });
        return true;
      } catch (error) {
        const stopped = job.signal.aborted;
        results.set(index, { error: stopped ? 'Stopped.' : error.message, code, stdin });
        if (!stopped) log.log(error.message, 'error');
        progress.end(stopped ? 'Cancelled' : 'Python could not finish', { success: false });
        return !stopped && error.message.includes('Time limit');
      } finally {
        active = undefined;
        changed();
      }
    },
  };
}
