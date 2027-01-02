import { mkdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createModelCache, offlineByDefault, probeOnnxRuntime, resolveThreads, sha256Bytes as sha256 } from '@neurodesk/node-drivers/models';
import { assertNewOutput, writeAtomically } from '@neurodesk/node-drivers/output-dir';
import { readVolume } from '@neurodesk/synthsr';
import { runSynthstrip } from '@neurodesk/synthstrip';
import { fetchBytesWithRetry } from '@neurodesk/webapp-components/fetch';
import packageJson from '../package.json' with { type: 'json' };
import { ENSEMBLE_SIZES, FLAMES_FOLDS, SYNTHSTRIP } from './assets.js';
import { MAX_INPUT_VOXELS, runFolds, toNetworkResolution } from './pipeline.js';
import { lesionResults, outputNames, resampledFlairName } from './results.js';

// Set before loading the native library, including direct users of the Node API.
process.env.ORT_DISABLE_TELEMETRY ??= '1';
const ort = await import('onnxruntime-node');

export const MODEL_ASSETS = Object.freeze([SYNTHSTRIP, ...FLAMES_FOLDS]);

export { resolveThreads };

const arrayBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

const MODEL_CACHE = createModelCache({
  app: 'flames',
  tool: 'flames',
  envVar: 'NEURODESK_FLAMES_MODEL_DIR',
  assets: MODEL_ASSETS,
  fetchBytes: (url) => fetchBytesWithRetry(url, {}, { retryTransient: true, retries: 3 }),
});

// Named after the installed set, so a re-pinned model never meets a stale cached copy.
export const defaultCacheDir = () => MODEL_CACHE.defaultCacheDir();

export async function downloadModels({ cacheDir = defaultCacheDir(), offline = offlineByDefault(), onProgress = () => {} } = {}) {
  return MODEL_CACHE.downloadModels({ cacheDir, offline, onProgress });
}

export async function checkInstallation() {
  const { onnxRuntime, executionProvider } = await probeOnnxRuntime(ort);
  const models = process.env.NEURODESK_FLAMES_MODEL_DIR ? await downloadModels({ offline: true }) : null;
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

const positiveInteger = (value) => (typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value);

export function resolveFolds(value = 1) {
  const folds = positiveInteger(value);
  if (!ENSEMBLE_SIZES.includes(folds)) throw new Error(`Folds must be ${ENSEMBLE_SIZES.join(' or ')}, not "${value}".`);
  return folds;
}

export async function segment({
  input,
  output,
  folds = 1,
  skullStripped = false,
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineByDefault(),
  onProgress = () => {},
} = {}) {
  if (!input || !output) throw new Error('An input image and an output directory are required.');
  const foldCount = resolveFolds(folds);
  const intraOpNumThreads = resolveThreads(threads);
  const destination = resolve(output);
  await assertNewOutput(destination);
  const flair = readVolume(arrayBuffer(await readFile(input)), { maxVoxels: MAX_INPUT_VOXELS });
  const options = { cacheDir, offline, onProgress: (message) => onProgress(undefined, message) };
  const load = async (asset) => {
    const bytes = await readFile(await MODEL_CACHE.ensureAsset(asset, options));
    // Verify the bytes handed to the runtime too, in case the file changed after preflight.
    if (bytes.length !== asset.bytes || sha256(bytes) !== asset.sha256) {
      throw new Error(`Cached ${asset.filename} failed checksum verification.`);
    }
    return bytes;
  };
  const sessionOptions = {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
    intraOpNumThreads,
    interOpNumThreads: 1,
  };
  const createSession = (bytes) => ort.InferenceSession.create(bytes, sessionOptions);
  // Every model is verified before any computation, so a missing or corrupt file fails at once.
  const selected = FLAMES_FOLDS.slice(0, foldCount);
  for (const asset of [...(skullStripped ? [] : [SYNTHSTRIP]), ...selected]) {
    await MODEL_CACHE.ensureAsset(asset, options);
  }
  const started = performance.now();
  const { volume, brainMask: nonzero, resampledFrom } = toNetworkResolution(flair, { skullStripped });
  let brainMask = nonzero;
  if (!skullStripped) {
    const stripped = await runSynthstrip({
      volume,
      loadModel: async () => ({ bytes: await load(SYNTHSTRIP), hash: SYNTHSTRIP.sha256 }),
      createSession,
      Tensor: ort.Tensor,
      onProgress: (value, message) => onProgress(0.1 * value, message),
    });
    brainMask = stripped.mask.data;
  }
  const { probability, windows, resampledShape } = await runFolds({
    volume,
    brainMask,
    folds: selected.length,
    loadModel: (n) => load(selected[n]),
    createSession,
    Tensor: ort.Tensor,
    onPatch: (n, total) => onProgress(0.1 + 0.9 * n / total, `Segmenting lesions · patch ${n} of ${total}`),
  });
  const results = lesionResults(volume, probability, { resampled: Boolean(resampledFrom) });
  const names = outputNames(basename(input));
  const files = [names.mask, names.probability, names.table, ...(resampledFrom ? [resampledFlairName(basename(input))] : [])];
  await mkdir(destination, { recursive: true });
  await writeAtomically(join(destination, names.mask), new Uint8Array(results.mask));
  await writeAtomically(join(destination, names.probability), new Uint8Array(results.probability));
  await writeAtomically(join(destination, names.table), results.tsv);
  if (resampledFrom) await writeAtomically(join(destination, files[3]), new Uint8Array(results.resampledFlair));
  return {
    output: destination,
    files,
    ...results.summary,
    provenance: {
      app: `FLAMeS command line ${packageJson.version}`,
      models: selected.map((fold) => ({ file: fold.filename, sha256: fold.sha256 })),
      brainMask: skullStripped ? 'nonzero voxels' : 'SynthStrip',
      inference: 'ONNX Runtime Node',
      onnxruntime: ort.env.versions.node,
      executionProvider: 'cpu',
      threads: intraOpNumThreads,
      ...(resampledFrom && { inputResampled: { from: resampledFrom, to: volume.dims } }),
      resampledShape,
      windows,
      seconds: Math.round((performance.now() - started) / 100) / 10,
    },
  };
}
