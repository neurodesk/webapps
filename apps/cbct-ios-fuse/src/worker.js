import { fuseCbctAndIos } from './core/cbctIosFuse.js';

globalThis.onmessage = (event) => {
  const { cbctVol, iosMesh, options } = event.data || {};
  try {
    const result = fuseCbctAndIos(cbctVol, iosMesh, {
      ...options,
      onProgress: (pct, message) => {
        globalThis.postMessage({ type: 'progress', pct, message });
      },
    });
    const alignedVerts = result.alignedIosMesh.vertices;
    const alignedIdx = result.alignedIosMesh.indices;
    globalThis.postMessage(
      {
        type: 'done',
        result: {
          ...result,
          alignedIosMesh: {
            ...result.alignedIosMesh,
            vertices: alignedVerts,
            indices: alignedIdx,
          },
        },
      },
      [alignedVerts.buffer, alignedIdx.buffer],
    );
  } catch (err) {
    globalThis.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
