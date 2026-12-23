import { decodeNiftiBuffer, isGzipped } from '@neurodesk/webapp-components/file-io';

export const PRE_INFERENCE_OPTIONAL_STEPS = Object.freeze(['downsample', 'n4', 'denoise']);
export const PRE_INFERENCE_STEPS = Object.freeze([...PRE_INFERENCE_OPTIONAL_STEPS, 'inference']);

/**
 * Optional preprocessing steps that precede `targetStep` and have not yet been
 * run or explicitly skipped.
 */
export function getOptionalStepsBefore(targetStep) {
  if (targetStep === 'inference') return [...PRE_INFERENCE_OPTIONAL_STEPS];
  const index = PRE_INFERENCE_OPTIONAL_STEPS.indexOf(targetStep);
  return index > 0 ? PRE_INFERENCE_OPTIONAL_STEPS.slice(0, index) : [];
}

/**
 * Determine which pipeline sections and step buttons should be enabled.
 * Preprocessing WASM must be initialized and volume loading must be complete
 * before any optional step or vessel segmentation is enabled.
 */
export function getEnabledSteps({
  hasInput = false,
  wasmAvailable = false,
  loadStatus = 'pending',
  inferenceStatus = 'pending',
  isRunning = false,
} = {}) {
  const sections = new Set();
  const buttons = new Set();
  if (!hasInput || !wasmAvailable || loadStatus !== 'complete') {
    return { sections, buttons };
  }

  for (const step of PRE_INFERENCE_STEPS) {
    sections.add(step);
  }
  if (inferenceStatus === 'complete') {
    sections.add('bet');
  }
  if (!isRunning) {
    for (const step of sections) {
      buttons.add(step);
    }
  }
  return { sections, buttons };
}

/**
 * Read and gunzip a NIfTI input once so neither NiiVue nor the worker repeats
 * gzip decompression on the same volume.
 */
export async function prepareInputVolume(file, {
  decode = decodeNiftiBuffer,
  FileCtor = globalThis.File,
} = {}) {
  const rawData = await file.arrayBuffer();
  const compressed = isGzipped(rawData);
  const inputData = compressed ? await decode(rawData) : rawData;
  const viewerFile = compressed
    ? new FileCtor([inputData], file.name.replace(/\.gz$/i, ''), { type: 'application/octet-stream' })
    : file;
  return { inputData, viewerFile, compressed };
}
