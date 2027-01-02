// Runs the EEG row filtering in Web Workers, so several rows are filtered at the same time and the
// main thread stays free. Only used by filterMontageRows (eegViewerUtils.js), which decides between
// these workers and filtering on the main thread.
import { createWorkerPool, defaultWorkerCount } from '@neurodesk/webapp-components/worker/pool';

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
  return Math.min(jobCount, defaultWorkerCount({ maxWorkers: MAX_FILTER_WORKERS }));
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
export async function filterRowsInWorkers(jobs, getSamples, fs, { signal } = {}) {
  signal?.throwIfAborted();
  if (jobs.length === 0) return new Map();

  const pool = createWorkerPool({
    // written out in full here because Vite only bundles the worker file in this exact form
    createWorker: () =>
      new Worker(new URL('../workers/eegFilter.worker.js', import.meta.url), {
        type: 'module',
      }),
    size: getWorkerCount(jobs.length),
    lazy: false,
    signal,
    errorMessage: 'EEG filter worker crashed',
    taskErrorMode: 'fail-pool',
    parseReply: (data, activeJob) => {
      const meta = activeJob.meta;
      // the answer must be for the row this worker was given
      if (!meta || data.rowIndex !== meta.index || data.rowId !== meta.row.id) {
        return { error: new Error('EEG filter worker returned a result for an unexpected row') };
      }
      // the filter itself threw: rebuild the error from the name and message the worker sent
      if (data.type === 'error') {
        const error = new Error(data.error?.message ?? 'EEG filter worker failed');
        error.name = data.error?.name ?? 'Error';
        return { error };
      }
      if (data.type !== 'result' || !data.samples) {
        return { error: new Error('EEG filter worker returned an invalid result') };
      }
      const samples =
        data.samples instanceof Float64Array ? data.samples : new Float64Array(data.samples);
      if (samples.length !== meta.samplesLength) {
        return {
          error: new Error(`EEG filter worker returned an invalid sample count for row ${meta.row.id}`),
        };
      }
      return { value: samples };
    },
  });

  try {
    const filtered = await pool.map(jobs, (job) => {
      // always a copy: the buffer is moved to the worker below, which would empty the original
      const samples = Float64Array.from(getSamples(job));
      return {
        message: {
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
        transfer: [samples.buffer],
        meta: { ...job, samplesLength: samples.length },
      };
    });
    return new Map(jobs.map(({ index }, i) => [index, filtered[i]]));
  } finally {
    await pool.close();
  }
}
