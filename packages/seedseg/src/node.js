import { mkdir, readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createModelCache, offlineByDefault, probeOnnxRuntime, sha256Bytes as sha256 } from '@neurodesk/node-drivers/models';
import { assertNewOutput, writeAtomically } from '@neurodesk/node-drivers/output-dir';
import { runInference } from './pipeline.js';
import { MODEL_ASSETS, MODEL_SEEDS, resolveModelChoice, resolveModels, validateSelection } from './assets.js';
import { outputNames } from './results.js';
import runtimeManifest from '../runtime.manifest.json' with { type: 'json' };
import { fileURLToPath, pathToFileURL } from 'node:url';
process.env.ORT_DISABLE_TELEMETRY ??= '1';
const ort = await import('onnxruntime-node');
export { MODEL_ASSETS, MODEL_SEEDS };
const arrayBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

const MODEL_CACHE = createModelCache({
  app: 'seedseg',
  envVar: 'NEURODESK_SEEDSEG_MODEL_DIR',
  assets: MODEL_ASSETS,
});

export const defaultCacheDir = () => MODEL_CACHE.defaultCacheDir();

export async function downloadModels({ cacheDir = defaultCacheDir(), model = 'web', offline = offlineByDefault(), onProgress = () => {} } = {}) {
  resolveModels(undefined, { model });
  const assets = MODEL_ASSETS.filter(asset => asset.pipeline === 'legacy-v1' || asset.model === model);
  return MODEL_CACHE.downloadModels({ assets, cacheDir, offline, onProgress });
}

export async function checkInstallation() {
  const { onnxRuntime, executionProvider } = await probeOnnxRuntime(ort, {
    sessionOptions: { intraOpNumThreads: 4, interOpNumThreads: 1 },
  });
  await loadQsm();
  const models = process.env.NEURODESK_SEEDSEG_MODEL_DIR ? await downloadModels({ offline: true }) : null;
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    onnxRuntime,
    executionProvider,
    qsmVersion: runtimeManifest.version,
    ...(models ? { models } : {}),
  };
}

export function withStderrLogging(callback) {
  const previous = console.log;
  console.log = (...messages) => console.error(...messages);
  try {
    return callback();
  } finally {
    console.log = previous;
  }
}

export async function loadQsm() {
  const root = fileURLToPath(new URL('../runtime/', import.meta.url));
  const files = new Map();
  for (const file of runtimeManifest.files) {
    const bytes = await readFile(join(root, file.name));
    if (sha256(bytes) !== file.sha256) throw new Error(`QSM runtime ${file.name} failed checksum verification.`);
    files.set(file.name, bytes);
  }
  const qsm = await import(pathToFileURL(join(root, 'qsm_wasm.js')).href);
  qsm.initSync({ module: files.get('qsm_wasm_bg.wasm') });
  return {
    makehomogeneous_wasm(...args) {
      // The pinned QSM host binding logs synchronously with console.log.
      // Keep CLI stdout machine-readable without changing the verified runtime.
      return withStderrLogging(() => qsm.makehomogeneous_wasm(...args));
    },
  };
}

function integer(value, name, maximum = Infinity) {
  const number = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 1 || number > maximum) {
    throw new Error(`${name} must be a positive integer${Number.isFinite(maximum) ? ` up to ${maximum}` : ''}.`);
  }
  return number;
}

export function resolveSettings({ pipeline, models, ensemble, folds, model: requested, mirror = false, threshold = 0.1, nMarkers = 3, threads } = {}) {
  if (models !== undefined && ensemble !== undefined) throw new Error('Choose --models or --ensemble, not both.');
  const method = resolveModelChoice({ pipeline, model: requested, models, ensemble, folds, mirror }) === 'v1' ? 'legacy-v1' : 'nnunet-v2';
  const model = ['web', 'fp32'].includes(requested) ? requested : 'web';
  const selection = ensemble === undefined
    ? (method === 'legacy-v1' ? models : folds)
    : MODEL_SEEDS.slice(0, integer(ensemble, 'Ensemble', 4));
  const selected = resolveModels(selection, { pipeline: method, model });
  const probability = typeof threshold === 'string' && threshold.trim() ? Number(threshold) : threshold;
  const markers = integer(nMarkers, 'Top-N markers', 10);
  validateSelection({ threshold: probability, nMarkers: markers, mirror });
  return { pipeline: method, model, mirror, models: selected, threshold: probability, nMarkers: markers,
    threads: integer(threads ?? process.env.SLURM_CPUS_PER_TASK ?? Math.min(4, availableParallelism()), 'Threads') };
}

export async function segment({ input, output, pipeline, models, ensemble, folds, model, mirror, threshold, nMarkers, threads,
  cacheDir = defaultCacheDir(), offline = offlineByDefault(), onProgress = () => {} } = {}) {
  if (!input || !output) throw new Error('An input image and an output directory are required.');
  const settings = resolveSettings({ pipeline, models, ensemble, folds, model, mirror, threshold, nMarkers, threads });
  const destination = resolve(output);
  await assertNewOutput(destination);
  const inputData = arrayBuffer(await readFile(input));
  const verified = new Map();
  for (const asset of settings.models) {
    verified.set(asset.id, await MODEL_CACHE.loadAsset(asset, { cacheDir, offline, onProgress: message => onProgress(undefined, message) }));
  }
  const qsm = await loadQsm();
  const started = performance.now();
  const result = await runInference(inputData, {
    pipeline: settings.pipeline, model: settings.model, mirror: settings.mirror,
    folds: settings.models.map(asset => asset.id), selectedModels: settings.models.map(asset => asset.id), threshold: settings.threshold,
    nMarkers: settings.nMarkers, qsm, Tensor: ort.Tensor, decompress: gunzipSync,
    createSession: bytes => ort.InferenceSession.create(bytes, { executionProviders: ['cpu'],
      graphOptimizationLevel: 'all', intraOpNumThreads: settings.threads, interOpNumThreads: 1 }),
    loadModel: async asset => verified.get(asset.id),
    events: { progress: onProgress, log: message => onProgress(undefined, message) },
  });
  const names = outputNames(settings.models.length, settings.pipeline);
  await mkdir(destination, { recursive: true });
  for (const [stage, { niftiData }] of Object.entries(result.stages)) {
    await writeAtomically(join(destination, names[stage]), new Uint8Array(niftiData));
  }
  if (result.detections) await writeAtomically(join(destination, 'detections.json'), JSON.stringify(result.detections, null, 2) + '\n');
  return { pipeline: settings.pipeline, model: settings.model, mirror: settings.mirror, detections: result.detections,
    output: destination, files: [...Object.values(names), ...(result.detections ? ['detections.json'] : [])], markerVoxels: result.markerVoxels,
    models: result.models, threshold: settings.threshold, nMarkers: settings.nMarkers,
    threads: settings.threads, onnxRuntime: ort.env.versions.node, executionProvider: 'cpu',
    qsmVersion: runtimeManifest.version, seconds: (performance.now() - started) / 1000 };
}
