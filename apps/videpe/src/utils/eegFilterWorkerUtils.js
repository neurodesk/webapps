import { getTukeyWindow, applyMontageRowFilter } from './eegFilters';

// The last Tukey window, kept between rows: all rows of a run have the same length, so each worker
// builds it only once
let cachedWindowLength = 0;
let cachedSampleRate = 0;
let cachedWindow;

/**
 * Filters one row inside a worker. Uses the same applyMontageRowFilter and the same window as the
 * main-thread filtering in filterMontageRows, so both give identical results. Kept apart from
 * eegFilter.worker.js so it can be tested without a real worker.
 *
 * @param {Float64Array} samples - The row's full buffered signal, already re-referenced.
 * @param {{ highPass: number|null, lowPass: number|null, notch: number|null, notchHarmonics?: boolean }} row -
 *   The row's filter settings in Hz (`null` = off).
 * @param {number} fs - Sampling frequency in Hz.
 * @returns {Float64Array} The filtered signal, same length as `samples`. A typed array, so the
 *   worker can move it back to the main thread without copying.
 */
export function filterRowSamples(samples, row, fs) {
  const hasFilter = row.highPass !== null || row.lowPass !== null || row.notch !== null;
  let window;

  if (hasFilter) {
    const windowLength = samples.length + fs; // 1 second of padding, split before and after
    if (cachedWindowLength !== windowLength || cachedSampleRate !== fs) {
      cachedWindow = getTukeyWindow(windowLength, 0.1);
      cachedWindowLength = windowLength;
      cachedSampleRate = fs;
    }
    window = cachedWindow;
  }

  return applyMontageRowFilter(samples, row, fs, window);
}
