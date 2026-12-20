// Runs the EEG row filtering in Web Workers, so several rows are filtered at the same time and the
// main thread stays free. Only used by filterMontageRows (eegViewerUtils.js), which decides between
// these workers and filtering on the main thread.

// Upper limit, also on computers with more cores. More workers made filtering slower, see "Number of
// workers" in docs/filtering-development.md for the timings
const MAX_FILTER_WORKERS = 4;

/**
 * Picks how many workers to start: never more than there are rows, than MAX_FILTER_WORKERS, or than
 * the computer's cores minus one (kept free for the main thread).
 *
 * @param {number} jobCount - Number of rows to filter.
 * @returns {number} The number of workers, at least 1 when there are rows.
 */
function getWorkerCount(jobCount) {
  // a browser that doesn't report its core count is treated as having 2
  const hardwareConcurrency = globalThis.navigator?.hardwareConcurrency ?? 2;
  const availableWorkers = Math.max(1, hardwareConcurrency - 1);
  return Math.min(jobCount, MAX_FILTER_WORKERS, availableWorkers);
}

/**
 * Filters independent display rows in workers. Jobs retain their original row indexes so
 * results can be assembled in display order even when workers finish out of order.
 *
 * Each worker gets one row at a time and the next one when it's done. The workers are started for
 * this run only, and stopped when it finishes, fails or is aborted. If one row or
 * worker fails, the whole run rejects and filterMontageRows filters on the main thread instead.
 *
 * @param {{ index: number, row: object }[]} jobs - Rows that have at least one active filter.
 * @param {(job: { index: number, row: object }) => ArrayLike<number>} getSamples - Derives a
 *   row's samples on demand, avoiding copies for queued jobs.
 * @param {number} fs - Sampling frequency in Hz.
 * @param {{ signal?: AbortSignal }} [options] - `signal` cancels the run and stops its workers.
 * @returns {Promise<Map<number, Float64Array>>} Each row's filtered samples, keyed by row index, in
 *   the order of `jobs`.
 * @throws {DOMException} An AbortError when `signal` is aborted.
 * @throws {Error} When a worker can't start, crashes or returns an invalid result.
 */
export function filterRowsInWorkers(jobs, getSamples, fs, { signal } = {}) {
  signal?.throwIfAborted();
  if (jobs.length === 0) return Promise.resolve(new Map());

  const resultsByIndex = new Map();
  const workerCount = getWorkerCount(jobs.length);

  return new Promise((resolve, reject) => {
    const workers = [];
    const currentJobs = new Map(); // worker → the job it's working on
    let nextJob = 0; // index in `jobs` of the next row to hand out
    let completedJobs = 0;
    let settled = false; // true once the promise is resolved or rejected; anything later is ignored

    /** Stops all workers, also those still filtering, and stops listening for an abort. */
    function cleanup() {
      signal?.removeEventListener('abort', abort);
      for (const worker of workers) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      }
    }

    /**
     * Ends the whole run with an error; rows that were already filtered are dropped.
     *
     * @param {Error} error - What the run rejects with.
     */
    function fail(error) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    }

    /** Ends the run because a newer one replaced it or the viewer closed. */
    function abort() {
      // throwIfAborted throws the signal's own AbortError, which is what the run rejects with
      try {
        signal?.throwIfAborted();
      } catch (error) {
        fail(error);
      }
    }

    /** Ends the run successfully, once every row is filtered. */
    function finish() {
      if (settled) return;
      settled = true;
      cleanup();
      // built from `jobs`, so the rows are in display order and not in the order they finished
      resolve(new Map(jobs.map(({ index }) => [index, resultsByIndex.get(index)])));
    }

    /**
     * Sends the next waiting row to a worker. Does nothing when no rows are left.
     *
     * @param {Worker} worker - A worker that isn't filtering a row right now.
     */
    function dispatch(worker) {
      if (settled) return;
      if (signal?.aborted) {
        abort();
        return;
      }

      const job = jobs[nextJob++];
      if (!job) return; // no rows left, other workers may still be busy

      try {
        // always a copy: the buffer is moved to the worker below, which would empty the original
        const samples = Float64Array.from(getSamples(job));
        const activeJob = { ...job, samplesLength: samples.length };
        currentJobs.set(worker, activeJob);
        worker.postMessage(
          {
            type: 'filter-row',
            rowIndex: job.index,
            rowId: job.row.id,
            row: {
              highPass: job.row.highPass,
              lowPass: job.row.lowPass,
              notch: job.row.notch,
              notchHarmonics: job.row.notchHarmonics,
            },
            fs,
            samples: samples.buffer,
          },
          [samples.buffer] // move the samples to the worker instead of copying them again
        );
      } catch (error) {
        fail(error);
      }
    }

    signal?.addEventListener('abort', abort, { once: true });

    try {
      for (let i = 0; i < workerCount; i++) {
        // written out in full here because Vite only bundles the worker file in this exact form
        const worker = new Worker(new URL('../workers/eegFilter.worker.js', import.meta.url), {
          type: 'module',
        });
        workers.push(worker);

        // a worker finished its row (or failed on it): check the answer, store it, send the next row
        worker.onmessage = ({ data }) => {
          const job = currentJobs.get(worker);
          // the answer must be for the row this worker was given
          if (!job || data.rowIndex !== job.index || data.rowId !== job.row.id) {
            fail(new Error('EEG filter worker returned a result for an unexpected row'));
            return;
          }

          // the filter itself threw: rebuild the error from the name and message the worker sent
          if (data.type === 'error') {
            const error = new Error(data.error?.message ?? 'EEG filter worker failed');
            error.name = data.error?.name ?? 'Error';
            fail(error);
            return;
          }
          if (data.type !== 'result' || !data.samples) {
            fail(new Error('EEG filter worker returned an invalid result'));
            return;
          }

          const samples =
            data.samples instanceof Float64Array ? data.samples : new Float64Array(data.samples);
          if (samples.length !== job.samplesLength) {
            fail(
              new Error(`EEG filter worker returned an invalid sample count for row ${job.row.id}`)
            );
            return;
          }

          currentJobs.delete(worker);
          resultsByIndex.set(job.index, samples);
          completedJobs++;
          if (completedJobs === jobs.length) finish();
          else dispatch(worker);
        };

        // the worker file couldn't be loaded, or the worker crashed outside the filter
        worker.onerror = (event) => {
          event.preventDefault();
          fail(event.error ?? new Error(event.message || 'EEG filter worker crashed'));
        };
      }

      // give every worker its first row; after that each one gets a new row when it finishes
      for (const worker of workers) dispatch(worker);
    } catch (error) {
      fail(error);
    }
  });
}
