import { parseInverseSolutionFieldtripBuffer } from '../loaders/parseInverseSolutionFieldtripCore';

// Web Worker that decodes FieldTrip *_inversefilters.mat files off the main thread.
// Started and terminated per file by parseInverseSolutionFieldtrip.js.
//
// Receives: { type: 'parse-inverse-solution', fileName: string, buffer: ArrayBuffer }
// Answers:  { type: 'result', result: object } (transferring result.flatSourceFilters.buffer)
//       or: { type: 'error', error: { name: string, message: string } }
self.addEventListener('message', ({ data }) => {
  if (data?.type !== 'parse-inverse-solution') return;

  try {
    const result = parseInverseSolutionFieldtripBuffer(data.buffer, data.fileName);
    const transfer =
      result.flatSourceFilters?.buffer instanceof ArrayBuffer
        ? [result.flatSourceFilters.buffer]
        : [];
    self.postMessage({ type: 'result', result }, transfer);
  } catch (error) {
    self.postMessage({
      type: 'error',
      error: { name: error?.name ?? 'Error', message: error?.message ?? String(error) },
    });
  }
});
