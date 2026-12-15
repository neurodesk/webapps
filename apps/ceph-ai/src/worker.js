// Ceph AI inference worker: fetches & verifies pinned CEPHA29 HRNet-W32 ONNX weights,
// initializes WebGPU or WASM session, runs 29-landmark detection, and decodes sub-pixel landmarks.
import * as ort from 'onnxruntime-web/webgpu';
import wasmURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmModuleURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { fetchModel } from '@neurodesk/webapp-components/worker';
import { MODEL } from './config.js';
import { decodeCepha29Heatmaps, preprocessCephalogramToTensor } from './core/cephAi.js';

ort.env.wasm.wasmPaths = { wasm: wasmURL, mjs: wasmModuleURL };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 1) : 1;

let cachedModelBytes = null;
let cachedSession = null;
let cachedBackend = null;
let webGpuRuntimeFailed = false;
const AUTO_ORIENT_LOW_THRESH = 0.25;

const progress = (pct, message) => self.postMessage({ type: 'progress', pct, message });
const log = (message) => self.postMessage({ type: 'log', message });

async function hasWebGpu() {
  if (!navigator.gpu) return false;
  try {
    return Boolean(await navigator.gpu.requestAdapter());
  } catch {
    return false;
  }
}

async function ensureModelBytes() {
  if (cachedModelBytes) return cachedModelBytes;
  progress(5, 'Downloading CEPHA29 HRNet-W32 model...');
  const t0 = performance.now();
  const bytes = await fetchModel(
    { url: MODEL.url, integrity: { bytes: MODEL.bytes, sha256: MODEL.sha256 } },
    {
      onProgress: ({ fraction }) => {
        const pct = 5 + Math.round(45 * (fraction || 0));
        progress(pct, `Downloading CEPHA29 model (${Math.round(100 * (fraction || 0))}%)...`);
      },
      requestFailureMessage: 'Could not download CEPHA29 model weights. Check your connection and retry.',
    },
  );
  cachedModelBytes = bytes;
  const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
  log(`Verified ${MODEL.filename} (${(bytes.byteLength / 1048576).toFixed(1)} MB) in ${elapsed}s.`);
  return cachedModelBytes;
}

async function ensureSession(requestedBackend) {
  let backend = requestedBackend;
  if (backend === 'auto') {
    backend = !webGpuRuntimeFailed && (await hasWebGpu()) ? 'webgpu' : 'wasm';
  }
  if (cachedSession && cachedBackend === backend) {
    return { session: cachedSession, backend };
  }
  if (cachedSession) {
    try {
      await cachedSession.release();
    } catch {
      // Ignore release errors when switching execution providers.
    }
    cachedSession = null;
    cachedBackend = null;
  }

  const bytes = await ensureModelBytes();
  progress(58, `Initializing ${backend === 'webgpu' ? 'WebGPU' : 'WebAssembly'} session...`);
  try {
    const session = await ort.InferenceSession.create(bytes, {
      executionProviders: [backend],
      graphOptimizationLevel: 'all',
    });
    cachedSession = session;
    cachedBackend = backend;
    log(`Initialized ONNX Runtime Web session on ${backend}.`);
    return { session, backend };
  } catch (err) {
    if (requestedBackend === 'auto' && backend === 'webgpu') {
      log(`WebGPU session failed (${err?.message || err}); falling back to WebAssembly.`);
      const session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
      cachedSession = session;
      cachedBackend = 'wasm';
      return { session, backend: 'wasm' };
    }
    throw err;
  }
}

self.onmessage = async (event) => {
  const { rgba, width, height, options } = event.data || {};
  try {
    const requestedBackend = options.backend || 'auto';
    let { session, backend } = await ensureSession(requestedBackend);

    const runSingleOrientation = async (flipHorizontal, label) => {
      progress(label === 'flipped' ? 84 : 70, `Preprocessing lateral cephalogram (${label}, 768×768)...`);
      const inputData = preprocessCephalogramToTensor(rgba, width, height, {
        targetSize: MODEL.imageSize,
        mean: MODEL.mean,
        std: MODEL.std,
        flipHorizontal,
      });

      progress(label === 'flipped' ? 88 : 78, `Running HRNet-W32 29-landmark inference (${backend})...`);
      const execute = async (sess) => {
        const inputTensor = new ort.Tensor('float32', inputData, [1, 3, MODEL.imageSize, MODEL.imageSize]);
        try {
          const outputs = await sess.run({ [MODEL.inputName]: inputTensor });
          const hmTensor = outputs[MODEL.outputName] || Object.values(outputs)[0];
          const heatmaps = new Float32Array(hmTensor.data);
          hmTensor.dispose?.();
          return heatmaps;
        } finally {
          inputTensor.dispose?.();
        }
      };

      let heatmaps;
      try {
        heatmaps = await execute(session);
      } catch (err) {
        if (requestedBackend === 'auto' && backend === 'webgpu') {
          webGpuRuntimeFailed = true;
          log(`WebGPU execution failed (${err?.message || err}); falling back to WebAssembly.`);
          const fb = await ensureSession('wasm');
          session = fb.session;
          backend = fb.backend;
          heatmaps = await execute(session);
        } else {
          throw err;
        }
      }

      return decodeCepha29Heatmaps(heatmaps, width, height, {
        hmSize: MODEL.heatmapSize,
        inputSize: MODEL.imageSize,
        confidenceThreshold: options.confidenceThreshold,
        flipHorizontal,
      });
    };

    const t0 = performance.now();
    const explicitFlip = Boolean(options.flipHorizontal);
    let decoded = await runSingleOrientation(explicitFlip, explicitFlip ? 'mirrored' : 'standard');
    let autoFlipped = false;
    let effectiveFlipHorizontal = explicitFlip;

    const countLowFixed = (dec) => dec.landmarkList.filter((lm) => lm.confidence < AUTO_ORIENT_LOW_THRESH).length;

    // Auto-detect left-facing radiographs independently of the UI reporting threshold
    const origLowFixed = countLowFixed(decoded);
    if (!explicitFlip && (origLowFixed >= 8 || decoded.meanConfidence < 0.55)) {
      log(
        `Low initial confidence (mean ${decoded.meanConfidence}, ${origLowFixed} landmarks < ${AUTO_ORIENT_LOW_THRESH}); testing mirrored left-facing orientation...`,
      );
      const flipped = await runSingleOrientation(true, 'flipped');
      const flippedLowFixed = countLowFixed(flipped);
      if (
        flipped.meanConfidence > decoded.meanConfidence + 0.10
        && flippedLowFixed <= origLowFixed
      ) {
        decoded = flipped;
        autoFlipped = true;
        effectiveFlipHorizontal = true;
        log(
          `Adopted mirrored left-facing pass (mean confidence ${flipped.meanConfidence}, ${flippedLowFixed} landmarks < ${AUTO_ORIENT_LOW_THRESH}).`,
        );
      }
    }

    const inferenceMs = Math.round(performance.now() - t0);
    progress(96, 'Decoded 29 sub-pixel landmark peaks.');
    log(`HRNet-W32 detected 29 landmarks in ${inferenceMs} ms (${backend}${autoFlipped ? ', auto-flipped left-facing' : ''}).`);
    self.postMessage({
      type: 'done',
      backend,
      inferenceMs,
      autoFlipped,
      effectiveFlipHorizontal,
      landmarks: decoded.landmarks,
      lowConfidenceSymbols: decoded.lowConfidenceSymbols,
    });
  } catch (err) {
    self.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
