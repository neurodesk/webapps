// Dedicated Web Worker for GLMsingle single-trial fMRI beta estimation.

import { runNiftiPipeline, runRoiPipeline } from './pipeline.js';

let activeController = null;

self.onmessage = async (event) => {
  const { type, id, payload } = event.data || {};
  if (type === 'cancel') {
    activeController?.abort();
    return;
  }
  if (type !== 'run-nifti' && type !== 'run-roi') return;

  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;

  const onProgress = (fraction, message) => {
    self.postMessage({ type: 'progress', id, fraction, message });
  };

  try {
    let result;
    if (type === 'run-nifti') {
      result = await runNiftiPipeline({
        ...payload,
        onProgress,
        signal: controller.signal,
      });
    } else {
      result = runRoiPipeline({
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
    if (result.files) {
      for (const buf of Object.values(result.files)) addBuf(buf);
    }
    if (result.inspectArrays) {
      for (const arr of Object.values(result.inspectArrays)) {
        if (arr?.buffer) addBuf(arr.buffer);
      }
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
