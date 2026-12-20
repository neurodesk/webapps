import { filterRowSamples } from '../utils/eegFilterWorkerUtils';

// Web Worker that filters one EEG row per message. Started and stopped by filterRowsInWorkers
// (eegFilterWorkerPool.js).
//
// Receives: { type: 'filter-row', rowIndex, rowId, row (filter settings), fs, samples (ArrayBuffer) }
// Answers:  { type: 'result', rowIndex, rowId, samples (Float64Array) }
//       or: { type: 'error', rowIndex, rowId, error: { name, message } }
self.addEventListener('message', ({ data }) => {
  if (data.type !== 'filter-row') return;

  try {
    const samples = new Float64Array(data.samples);
    const result = filterRowSamples(samples, data.row, data.fs);
    self.postMessage(
      {
        type: 'result',
        rowIndex: data.rowIndex,
        rowId: data.rowId,
        samples: result,
      },
      [result.buffer] // move the result to the main thread instead of copying it
    );
  } catch (error) {
    // send the error back, so the main thread knows which row failed and can end the run
    self.postMessage({
      type: 'error',
      rowIndex: data.rowIndex,
      rowId: data.rowId,
      error: { name: error.name, message: error.message },
    });
  }
});
