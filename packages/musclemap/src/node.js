import { mkdir, readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createModelCache, offlineByDefault, probeOnnxRuntime, resolveThreads as baseResolveThreads, sha256Bytes } from '@neurodesk/node-drivers/models';
import { assertNewOutput, writeAtomically } from '@neurodesk/node-drivers/output-dir';
import { parseNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti';
import { createMuscleMapPipeline } from './pipeline.js';
import { MODELS } from './model-catalog.generated.js';
import { metricsCsv, outputNames } from './results.js';
process.env.ORT_DISABLE_TELEMETRY ??= '1';
const ort = await import('onnxruntime-node');
export const MODEL_KEYS = MODELS.map(model => `${model.id}-v${model.modelVersion}`);
export const MODEL_ASSETS = MODELS.map(model => ({
  ...model.asset,
  filename: basename(new URL(model.asset.url).pathname)
}));
const MODEL_SET = sha256Bytes(JSON.stringify(MODEL_ASSETS.map(asset => asset.sha256))).slice(0, 16);
export function selectModel(key = 'wholebody-v1.4') {
  const normalized = typeof key === 'string' && key.startsWith('musclemap-') ? key.slice('musclemap-'.length) : key;
  const index = MODELS.findIndex((model, index) => MODEL_KEYS[index] === normalized || (model.id === normalized && model.status === 'active') || (model.id === normalized && !MODELS.some(other => other.id === normalized && other.status === 'active')));
  if (index < 0) throw new Error(`Unknown model "${key}". Choose ${MODEL_KEYS.join(', ')}.`);
  return { model: MODELS[index], asset: MODEL_ASSETS[index] };
}
const arrayBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

const MODEL_CACHE = createModelCache({
  app: 'musclemap',
  envVar: 'NEURODESK_MUSCLEMAP_MODEL_DIR',
  assets: MODEL_ASSETS,
  revision: MODEL_SET,
});

export const defaultCacheDir = () => MODEL_CACHE.defaultCacheDir();

export async function downloadModels({ cacheDir = defaultCacheDir(), offline = offlineByDefault(), onProgress = () => {} } = {}) {
  return MODEL_CACHE.downloadModels({ cacheDir, offline, onProgress });
}

export async function checkInstallation() {
  const { onnxRuntime, executionProvider } = await probeOnnxRuntime(ort);
  const models = process.env.NEURODESK_MUSCLEMAP_MODEL_DIR ? await downloadModels({ offline: true }) : null;
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    onnxRuntime,
    executionProvider,
    ...(models ? { models } : {}),
  };
}

export function resolveThreads(value = process.env.SLURM_CPUS_PER_TASK || Math.min(4, availableParallelism())) {
  return baseResolveThreads(value);
}


function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${name} must be a positive integer`);
  return number;
}
export function validateSettings({ model: key, overlap, sourceChunkSize = 17, batchSize = 1,
  imfMethod = 'none', imfComponents = 2 } = {}) {
  const { model, asset } = selectModel(key);
  const selectedOverlap = overlap === undefined ? model.preprocessing.overlapDefault : Number(overlap);
  if (!Number.isFinite(selectedOverlap) || selectedOverlap < 0 || selectedOverlap >= 1) throw new Error('Overlap must be in [0, 1)');
  const sourceChunk = sourceChunkSize === 'full' ? 'full' : positiveInteger(sourceChunkSize, 'Source chunk size');
  const batch = positiveInteger(batchSize, 'Batch size');
  if (![1, 2, 4, 8].includes(batch)) throw new Error('Batch size must be 1, 2, 4 or 8');
  if (!['none', 'kmeans', 'gmm', 'dixon', 'both-kmeans', 'both-gmm'].includes(imfMethod)) throw new Error('Unknown IMF method');
  const components = Number(imfComponents);
  if (![2, 3].includes(components)) throw new Error('IMF components must be 2 or 3');
  return { model, asset, settings: {
    model, overlap: selectedOverlap, sourceChunkSize: sourceChunk, chunkSize: batch,
    calculateMetrics: true,
    imfMetrics: { enabled: imfMethod !== 'none', method: imfMethod.endsWith('gmm') ? 'gmm' : 'kmeans',
      components, mode: imfMethod === 'dixon' ? 'dixon' : imfMethod.startsWith('both-') ? 'both' : 'threshold' }
  } };
}
export async function segment({ input, output, model, threads, cacheDir = defaultCacheDir(),
  offline = offlineByDefault(), onProgress = () => {}, fat, water, ...options } = {}) {
  if (!input || !output) throw new Error('An input image and output directory are required');
  const selected = validateSettings({ model, ...options });
  const intraOpNumThreads = resolveThreads(threads);
  const destination = resolve(output);
  await assertNewOutput(destination);
  const imf = selected.settings.imfMetrics;
  if (imf.enabled && imf.mode !== 'threshold' && (!fat || !water)) throw new Error('Dixon IMF requires --fat and --water images');
  if ((fat || water) && (!imf.enabled || imf.mode === 'threshold')) throw new Error('Fat/water inputs require a Dixon IMF method');
  const bytes = arrayBuffer(await readFile(input));
  const parsed = parseNiftiVolume(bytes, { decompress: gunzipSync });
  if (parsed.header.dims.slice(4).some(size => size > 1)) throw new Error('Input must be one 3D NIfTI volume');
  const modelBytes = await MODEL_CACHE.loadAsset(selected.asset, { cacheDir, offline, onProgress: message => onProgress(undefined, message) });
  const pipeline = createMuscleMapPipeline({
    Tensor: ort.Tensor,
    createSession: data => ort.InferenceSession.create(new Uint8Array(data), {
      executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads, interOpNumThreads: 1
    }),
    loadModel: async () => arrayBuffer(modelBytes),
    decompress: gunzipSync,
    events: { progress: onProgress, log: message => onProgress(undefined, message) }
  });
  const started = performance.now();
  const inferenceSettings = imf.enabled && imf.mode !== 'threshold'
    ? { ...selected.settings, imfMetrics: { enabled: false } }
    : selected.settings;
  let result = await pipeline.run({ inputData: bytes, settings: inferenceSettings });
  if (imf.enabled && imf.mode !== 'threshold') {
    result = await pipeline.metrics({
      segmentationInputs: [{ data: result.stages.segmentation.niftiData, labelSpaceId: selected.model.labelSpaceId,
        labelSpace: selected.model.labelSpace, encoding: 'sparse' }],
      metricSourceData: imf.mode === 'both' ? bytes : null,
      dixonFatData: arrayBuffer(await readFile(fat)), dixonWaterData: arrayBuffer(await readFile(water)),
      settings: { imfMetrics: imf }
    });
  }
  const names = outputNames(basename(input));
  const labels = result.detectedLabels.map(index => selected.model.labelSpace.labels[index]);
  const files = [
    [names.segmentation, new Uint8Array(result.stages.segmentation.niftiData)],
    [names.display, new Uint8Array(result.stages.segmentation_display.niftiData)],
    [names.metrics, metricsCsv(result.metrics, labels)]
  ];
  await mkdir(destination, { recursive: true });
  for (const [name, data] of files) await writeAtomically(join(destination, name), data);
  return { output: destination, files: files.map(([name]) => name),
    model: `${selected.model.id}-v${selected.model.modelVersion}`, labelSpaceId: selected.model.labelSpaceId,
    modelSha256: selected.asset.sha256, executionProvider: 'cpu', onnxRuntime: ort.env.versions.node, threads: intraOpNumThreads, seconds: (performance.now() - started) / 1000 };
}
