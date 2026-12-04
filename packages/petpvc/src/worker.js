// Dedicated module Web Worker for @neurodesk/petpvc.
import { runPetpvc } from './index.js';

self.onmessage = async ({ data }) => {
  const { id, petBytes, maskBytes = null, method, fwhmMm, iterations, labelNames = null } = data ?? {};
  try {
    const result = await runPetpvc({
      petBytes,
      maskBytes,
      method,
      fwhmMm,
      iterations,
      labelNames,
      onProgress: (value, message) => {
        self.postMessage({ type: 'progress', id, value, message });
      },
    });
    const transfer = [];
    let correctedNiftiBuffer = null;
    if (result.correctedNiftiBytes) {
      const owned = result.correctedNiftiBytes.byteOffset === 0
        && result.correctedNiftiBytes.byteLength === result.correctedNiftiBytes.buffer.byteLength
        ? result.correctedNiftiBytes.buffer
        : result.correctedNiftiBytes.slice().buffer;
      correctedNiftiBuffer = owned;
      transfer.push(owned);
    }
    self.postMessage(
      {
        type: 'result',
        id,
        method: result.method,
        dims: result.dims,
        spacingMm: result.spacingMm,
        maskKind: result.maskKind,
        regionCount: result.regionCount,
        correctedNiftiBuffer,
        regionalRows: result.regionalRows,
        regionalCsv: result.regionalCsv,
        nativeGtmTsv: result.nativeGtmTsv,
        gtmMatrixJson: result.gtmMatrixJson,
        conditionNumber: result.conditionNumber,
        zeroDenominatorVoxels: result.zeroDenominatorVoxels,
        logLikelihoods: result.logLikelihoods,
        warnings: result.warnings,
      },
      transfer,
    );
  } catch (error) {
    self.postMessage({
      type: 'error',
      id,
      message: error?.message ?? String(error),
    });
  }
};
