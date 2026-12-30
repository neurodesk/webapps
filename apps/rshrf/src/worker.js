// Web Worker for rsHRF estimation and blind BOLD deconvolution.
// Supports chunked parallel execution across a worker pool as well as full-volume and ROI jobs.

import { runRsHrfMatrix } from './rshrf-core.js';
import { runNiftiPipeline, runTimeSeriesPipeline } from './pipeline.js';

let activeController = null;

self.onmessage = async (event) => {
  const { type, id, payload } = event.data || {};
  if (type === 'cancel') {
    activeController?.abort();
    return;
  }
  if (type !== 'run-nifti' && type !== 'run-timeseries' && type !== 'run-chunk') return;

  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;

  const onProgress = (fraction, done, total) => {
    self.postMessage({ type: 'progress', id, fraction, done, total });
  };

  try {
    let result;
    if (type === 'run-chunk') {
      result = runRsHrfMatrix({
        ...payload,
        onProgress,
        signal: controller.signal,
      });
    } else if (type === 'run-nifti') {
      result = await runNiftiPipeline({
        ...payload,
        onProgress,
        signal: controller.signal,
      });
    } else {
      result = runTimeSeriesPipeline({
        ...payload,
        onProgress,
        signal: controller.signal,
      });
    }

    if (controller.signal.aborted) {
      self.postMessage({ type: 'cancelled', id });
      return;
    }

    const transfers = [];
    const seen = new Set();
    const addBuf = (buf) => {
      if (buf instanceof ArrayBuffer && !seen.has(buf)) {
        seen.add(buf);
        transfers.push(buf);
      }
    };
    if (type === 'run-chunk') {
      addBuf(result.height.buffer);
      addBuf(result.timeToPeak.buffer);
      addBuf(result.fwhm.buffer);
      addBuf(result.eventCount.buffer);
      addBuf(result.bestLags.buffer);
      addBuf(result.hrfCurves.buffer);
      addBuf(result.hrfTrCurves.buffer);
      addBuf(result.boldFiltered.buffer);
      addBuf(result.boldDeconv.buffer);
    } else if (result.mode === 'nifti') {
      addBuf(result.files.height.buffer);
      addBuf(result.files.t2p.buffer);
      addBuf(result.files.fwhm.buffer);
      addBuf(result.files.eventnumber.buffer);
      addBuf(result.files.deconv.buffer);
      addBuf(result.hrfCurves.buffer);
      addBuf(result.boldFiltered.buffer);
      addBuf(result.boldDeconv.buffer);
      addBuf(result.voxelIndices.buffer);
      addBuf(result.voxelToActive.buffer);
      addBuf(result.height.buffer);
      addBuf(result.timeToPeak.buffer);
      addBuf(result.fwhm.buffer);
      addBuf(result.eventCount.buffer);
      addBuf(result.bestLags.buffer);
    } else {
      addBuf(result.hrfCurves.buffer);
      addBuf(result.boldFiltered.buffer);
      addBuf(result.boldDeconv.buffer);
      addBuf(result.roiZFiltered.buffer);
      addBuf(result.roiZDeconv.buffer);
    }

    self.postMessage({ type: 'done', id, result }, transfers);
  } catch (error) {
    if (error?.name === 'AbortError' || controller.signal.aborted) {
      self.postMessage({ type: 'cancelled', id });
    } else {
      self.postMessage({
        type: 'error',
        id,
        message: error?.message || String(error),
      });
    }
  } finally {
    if (activeController === controller) activeController = null;
  }
};
