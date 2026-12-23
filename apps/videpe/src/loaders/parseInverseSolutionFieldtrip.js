import {
  extractInsideSourceIndices,
  parseInverseSolutionFieldtripBuffer,
} from './parseInverseSolutionFieldtripCore';

export { extractInsideSourceIndices, parseInverseSolutionFieldtripBuffer };

function parseInWorker(arrayBuffer, fileName, { signal } = {}) {
  signal?.throwIfAborted();

  return new Promise((resolve, reject) => {
    let worker = null;
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', handleAbort);
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
        worker = null;
      }
    };

    const fail = (error, { isWorkerRuntimeFailure = false } = {}) => {
      if (settled) return;
      settled = true;
      cleanup();
      error.isWorkerRuntimeFailure = isWorkerRuntimeFailure;
      reject(error);
    };

    const handleAbort = () => {
      try {
        signal?.throwIfAborted();
      } catch (abortErr) {
        fail(abortErr);
      }
    };

    signal?.addEventListener('abort', handleAbort, { once: true });

    try {
      worker = new Worker(
        new URL('../workers/inverseSolutionFieldtrip.worker.js', import.meta.url),
        { type: 'module' }
      );
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)), {
        isWorkerRuntimeFailure: true,
      });
      return;
    }

    worker.onmessage = ({ data }) => {
      if (settled) return;
      if (data?.type === 'result' && data.result) {
        settled = true;
        cleanup();
        resolve(data.result);
        return;
      }
      if (data?.type === 'error') {
        const error = new Error(data.error?.message ?? 'Inverse solution worker failed');
        error.name = data.error?.name ?? 'Error';
        fail(error, { isWorkerRuntimeFailure: false });
        return;
      }
      fail(new Error('Inverse solution worker returned an invalid message'), {
        isWorkerRuntimeFailure: true,
      });
    };

    worker.onerror = (event) => {
      event?.preventDefault?.();
      const err =
        event?.error instanceof Error
          ? event.error
          : new Error(event?.message || 'Inverse solution worker crashed');
      fail(err, { isWorkerRuntimeFailure: true });
    };

    try {
      worker.postMessage(
        { type: 'parse-inverse-solution', fileName, buffer: arrayBuffer },
        [arrayBuffer]
      );
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)), {
        isWorkerRuntimeFailure: true,
      });
    }
  });
}

// Parser to extract the following fields from *_inversefilters.mat:
//  - pos: (nDipoles,1) with [x,y,z] triplets indicating the 3D position of each dipole
//  - filter: (nDipoles,1), each either [] (outside point) or 3 sub-arrays of nChannels numbers
//  - inside: (nDipoles,1) flat array of 0 (outside brain) or 1 (inside brain)
//  - elec.label: nChannels channel name strings
//
// Runs off the main thread in a Web Worker when Workers are available, with an automatic
// main-thread fallback when Worker is unavailable (e.g. Node unit tests) or blocked.
export const parseInverseSolutionFieldtrip = async (file, { signal } = {}) => {
  signal?.throwIfAborted();
  const arrayBuffer = await file.arrayBuffer();
  signal?.throwIfAborted();

  if (typeof Worker !== 'undefined') {
    try {
      return await parseInWorker(arrayBuffer, file.name, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      if (!error?.isWorkerRuntimeFailure) {
        throw error;
      }
      console.warn(
        'Inverse solution worker failed, parsing on the main thread instead:',
        error
      );
      // arrayBuffer may have been transferred to the failed worker — re-read cleanly from file.
      const fallbackBuffer =
        arrayBuffer.byteLength > 0 ? arrayBuffer : await file.arrayBuffer();
      signal?.throwIfAborted();
      return parseInverseSolutionFieldtripBuffer(fallbackBuffer, file.name);
    }
  }

  return parseInverseSolutionFieldtripBuffer(arrayBuffer, file.name);
};
