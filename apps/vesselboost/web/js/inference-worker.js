import * as ort from '../wasm/ort.webgpu.bundle.min.mjs';
import {
  createWorkerEmitter,
  getOptimalWasmThreads,
  installWorkerRouter,
} from '../vendor/webapp-components/src/worker/index.js';
import { decodeNiftiBuffer, parseNiftiVolume } from '../vendor/webapp-components/src/file-io/NiftiUtils.js';
import { createVesselBoostPipeline } from '../vendor/vesselboost/src/pipeline.js';
import { fetchVerifiedModel } from '../vendor/vesselboost/src/browser-loader.js';
import { modelAsset } from '../vendor/vesselboost/src/assets.js';
import { MODEL_BASE_URL, ONNX_CONFIG } from './app/config.js';
import {
  createAdaptiveOrt,
  probeHardwareWebGpu,
  selectExecutionProviders,
} from './modules/execution-provider.js';
import * as preprocessing from '../preprocessing-wasm/preprocessing.js';

const events = createWorkerEmitter(self);
let pipeline;
let dependencies;
let webgpuProbe = { available: false, reason: 'not probed' };
function loadDependencies() {
  dependencies ||= Promise.all([
    preprocessing.default(),
    probeHardwareWebGpu(),
  ]).then(([, probe]) => {
    webgpuProbe = probe;
    ort.env.wasm.numThreads = getOptimalWasmThreads();
    ort.env.wasm.wasmPaths = '../wasm/';
    const executionProviders = selectExecutionProviders(
      ONNX_CONFIG.executionProviders,
      webgpuProbe.available
    );
    const adaptiveOrt = createAdaptiveOrt(ort, {
      webgpuAvailable: webgpuProbe.available,
      onProviderSelected: (provider) => {
        events.emit('execution-provider', { provider }, { transfer: false });
      },
      onFallback: (error, phase) => {
        events.log(
          `WebGPU inference ${phase} failed (${error?.message || error}); falling back to WASM`
        );
      },
    });
    pipeline = createVesselBoostPipeline({
      ort: adaptiveOrt,
      preprocessingWasm: preprocessing,
      parseVolume: (bytes) => parseNiftiVolume(bytes),
      events,
      modelBaseUrl: MODEL_BASE_URL,
      sessionOptions: {
        executionProviders,
        graphOptimizationLevel: ONNX_CONFIG.graphOptimizationLevel,
      },
      fetchModel: async (url, name, base, span) => {
        const asset = modelAsset(name);
        return fetchVerifiedModel(asset, {
          url,
          onInvalidCache: (error) => events.log(`Discarding cached model: ${error.message}`),
          onProgress: ({ fraction }) => {
            if (fraction !== null) events.progress(base + fraction * span, `Downloading ${name}`);
          },
        });
      },
    });
  });
  return dependencies;
}
installWorkerRouter({
  scope: self,
  getServices: loadDependencies,
  handle: async ({ type, data }) => {
    if (type === 'init') {
      if (webgpuProbe.available) {
        events.log(
          `WebGPU adapter available — using WebGPU with WASM fallback (${ort.env.wasm.numThreads} threads)`
        );
      } else {
        events.log(
          `Using WASM backend (${ort.env.wasm.numThreads} threads; ${webgpuProbe.reason})`
        );
      }
      events.log('Required preprocessing WASM ready (N4ITK + NLM + BET)');
      events.initialized({
        wasmPreprocessingAvailable: true,
        webgpuAvailable: webgpuProbe.available,
      });
      return;
    }
    const decoded = data && typeof data === 'object' ? { ...data } : data;
    if (decoded && typeof decoded === 'object') {
      for (const key of ['inputData', 'downsampleResultData', 'n4ResultData', 'denoiseResultData']) {
        if (decoded[key]) decoded[key] = await decodeNiftiBuffer(decoded[key]);
      }
    }
    await pipeline.dispatch(type, decoded);
  },
});
