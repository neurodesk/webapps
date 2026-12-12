import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGreedySingleThread } from '@neurodesk/greedy/single';
import { registerRigidGreedy, resliceAffineGreedy, resliceChainGreedy } from '@neurodesk/greedy';
import { runSynthstrip } from '@neurodesk/synthstrip';
import { loadSynthseg, runSynthseg } from '@neurodesk/synthseg';
import { fetchBytesWithRetry } from '@neurodesk/webapp-components/fetch';
import packageJson from '../package.json' with { type: 'json' };
import {
  ANNOTATION_MODES,
  LST_ATLAS,
  LST_MODELS,
  MODES,
  modelsForMode,
  SYNTHSEG,
  SYNTHSTRIP,
} from './assets.js';
import { runLstAi } from './pipeline.js';
import { buildLstResults, outputNames } from './results.js';

// Disable ONNX Runtime telemetry before loading the native addon.
process.env.ORT_DISABLE_TELEMETRY ??= '1';
const ort = await import('onnxruntime-node');

export const CORE_MODEL_ASSETS = Object.freeze([
  SYNTHSTRIP,
  LST_ATLAS.t1,
  LST_ATLAS.t1bet,
  LST_ATLAS.msmask,
  ...LST_MODELS,
]);
export const ALL_MODEL_ASSETS = Object.freeze([...CORE_MODEL_ASSETS, SYNTHSEG]);

const IDENTITY_MODEL = Buffer.from('CAc6NwoQCgF4EgF5IghJZGVudGl0eRIBZ1oPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAFCAhAN', 'base64');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const offlineByDefault = () => process.env.NEURODESK_OFFLINE === '1';

function installedSha256(assets) {
  const entries = assets.map(({ filename, sha256: digest }) => [filename, digest]).sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256(JSON.stringify(Object.fromEntries(entries)));
}

export function defaultCacheDir() {
  if (process.env.NEURODESK_LST_AI_MODEL_DIR) return process.env.NEURODESK_LST_AI_MODEL_DIR;
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(cache, 'neurodesk', 'lst-ai', installedSha256(CORE_MODEL_ASSETS).slice(0, 16));
}

async function writeAtomically(path, bytes) {
  const partial = `${path}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, bytes, { flag: 'wx' });
    await rename(partial, path);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

async function verifyCachedAsset(asset, path) {
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      size += chunk.length;
      hash.update(chunk);
    }
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (size !== asset.bytes || hash.digest('hex') !== asset.sha256) {
    throw new Error(`Cached ${asset.filename} failed checksum verification. Delete ${path} and download it again.`);
  }
  return true;
}

async function ensureAsset(asset, { cacheDir, offline, onProgress }) {
  const localName = basename(asset.filename);
  const path = join(cacheDir, localName);
  if (await verifyCachedAsset(asset, path)) return path;
  if (offline) {
    throw new Error(`${localName} is missing from offline model directory ${cacheDir}. Run "lst-ai download-models" while online, or reinstall the complete release.`);
  }
  onProgress(`Downloading ${localName}…`);
  const bytes = Buffer.from(await fetchBytesWithRetry(asset.url, {}, { retryTransient: true, retries: 3 }));
  if (bytes.length !== asset.bytes || sha256(bytes) !== asset.sha256) {
    throw new Error(`${localName} download failed checksum verification.`);
  }
  await mkdir(cacheDir, { recursive: true });
  await writeAtomically(path, bytes);
  return path;
}

export async function downloadModels({
  cacheDir = defaultCacheDir(),
  offline = offlineByDefault(),
  includeSynthseg = false,
  onProgress = () => {},
} = {}) {
  const assets = includeSynthseg ? ALL_MODEL_ASSETS : CORE_MODEL_ASSETS;
  for (const asset of assets) await ensureAsset(asset, { cacheDir, offline, onProgress });
  return { directory: resolve(cacheDir), count: assets.length, installedSha256: installedSha256(assets) };
}

export async function checkInstallation() {
  const session = await ort.InferenceSession.create(IDENTITY_MODEL, { executionProviders: ['cpu'] });
  const { y } = await session.run({ x: new ort.Tensor('float32', Float32Array.of(42), [1]) });
  await session.release();
  if (y.data[0] !== 42) throw new Error('ONNX Runtime CPU check failed.');
  await loadGreedySingleThread();
  const models = process.env.NEURODESK_LST_AI_MODEL_DIR ? await downloadModels({ offline: true }) : null;
  return {
    package: packageJson.name,
    version: packageJson.version,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    onnxRuntime: ort.env.versions.node,
    executionProvider: 'cpu',
    ...(models ? { models } : {}),
  };
}

const positiveInteger = (value) => (typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value);

export function resolveThreads(value = process.env.SLURM_CPUS_PER_TASK || availableParallelism()) {
  const threads = positiveInteger(value);
  if (!Number.isSafeInteger(threads) || threads < 1) throw new Error(`Threads must be a positive integer, not "${value}".`);
  return threads;
}

export function resolveMode(value = 'ensemble') {
  if (!MODES.includes(value)) throw new Error(`Mode must be ${MODES.join(' or ')}, not "${value}".`);
  return value;
}

export function resolveAnnotation(value = 'atlas') {
  if (!ANNOTATION_MODES.includes(value)) throw new Error(`Annotation mode must be ${ANNOTATION_MODES.join(', ')}, not "${value}".`);
  return value;
}

export function resolveThreshold(value = 0.5) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n >= 1) throw new Error(`Threshold must be between 0 and 1, not "${value}".`);
  return n;
}

export function resolveLesionThreshold(value = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Minimum lesion size (mm³) must be >= 0, not "${value}".`);
  return n;
}

async function assertNewOutput(directory) {
  let entries;
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (entries.length) throw new Error(`Output directory ${directory} is not empty.`);
}

export async function segment({
  t1,
  flair,
  output,
  mode = 'ensemble',
  annotate = 'atlas',
  skullStripped = false,
  threshold = 0.5,
  lesionThreshold = 0,
  probabilityMaps = false,
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineByDefault(),
  onProgress = () => {},
  onLog = () => {},
}) {
  const resolvedMode = resolveMode(mode);
  const resolvedAnnotate = resolveAnnotation(annotate);
  const resolvedThreshold = resolveThreshold(threshold);
  const resolvedLesionThreshold = resolveLesionThreshold(lesionThreshold);
  const resolvedThreads = resolveThreads(threads);
  const models = modelsForMode(resolvedMode);

  const outputDir = resolve(output);
  await assertNewOutput(outputDir);

  const [t1Buffer, flairBuffer] = await Promise.all([readFile(t1), readFile(flair)]);
  const loadAssetBytes = async (asset) => {
    const path = await ensureAsset(asset, { cacheDir, offline, onProgress: (msg) => onProgress(undefined, msg) });
    return readFile(path);
  };

  const sessionOpts = {
    executionProviders: ['cpu'],
    intraOpNumThreads: resolvedThreads,
    enableCpuMemArena: false,
    enableMemPattern: false,
  };

  const drivers = {
    loadAtlas: (key) => loadAssetBytes(LST_ATLAS[key]),
    createGreedy: async () => {
      const api = await loadGreedySingleThread();
      return {
        rigid: (args) => registerRigidGreedy({ api, ...args }),
        resliceAffine: (args) => resliceAffineGreedy({ api, ...args }),
        resliceChain: (args) => resliceChainGreedy({ api, ...args }),
      };
    },
    stripBrain: async (mniT1Vol, prog) => {
      const stripBytes = await loadAssetBytes(SYNTHSTRIP);
      const res = await runSynthstrip({
        volume: mniT1Vol,
        loadModel: async () => ({ bytes: stripBytes, hash: SYNTHSTRIP.sha256 }),
        createSession: (bytes) => ort.InferenceSession.create(bytes, sessionOpts),
        Tensor: ort.Tensor,
        onProgress: prog,
      });
      return res.mask.data;
    },
    segmentModel: async (modelSpec, inputTensor, dims) => {
      const modelPath = await ensureAsset(modelSpec, { cacheDir, offline, onProgress: (msg) => onProgress(undefined, msg) });
      const session = await ort.InferenceSession.create(modelPath, sessionOpts);
      try {
        const res = await session.run({ [modelSpec.graph.input]: new ort.Tensor('float32', inputTensor, [1, 2, ...dims]) });
        const out = res[modelSpec.graph.output];
        return { data: new Float32Array(out.data), backend: 'cpu' };
      } finally {
        await session.release();
      }
    },
    runSynthseg: async (mniT1Bytes, prog) => {
      const wasmPath = fileURLToPath(import.meta.resolve('@neurodesk/synthseg/wasm'));
      const wasm = await loadSynthseg(await readFile(wasmPath));
      const modelBytes = await loadAssetBytes(SYNTHSEG);
      const res = await runSynthseg({
        buffer: mniT1Bytes.buffer.slice(mniT1Bytes.byteOffset, mniT1Bytes.byteOffset + mniT1Bytes.byteLength),
        options: { fast: true, ct: false },
        wasm,
        loadModel: async () => ({ bytes: modelBytes, hash: SYNTHSEG.sha256 }),
        createSession: (bytes) => ort.InferenceSession.create(bytes, sessionOpts),
        onProgress: prog,
      });
      return new Uint8Array(res.buffer);
    },
  };

  const run = await runLstAi({
    t1Buffer,
    flairBuffer,
    models,
    options: {
      skullStripped,
      threshold: resolvedThreshold,
      lesionThresholdMm3: resolvedLesionThreshold,
      annotation: resolvedAnnotate,
      saveModelProbabilities: probabilityMaps,
    },
    drivers,
    onProgress,
    onLog,
  });

  const outputs = buildLstResults(run);
  const names = outputNames(basename(flair), {
    annotated: Boolean(outputs.annotated),
    modelProbabilities: outputs.modelProbabilities.map((m) => m.variant),
  });

  await mkdir(outputDir, { recursive: true });
  await writeAtomically(join(outputDir, names.mask), new Uint8Array(outputs.mask));
  await writeAtomically(join(outputDir, names.probability), new Uint8Array(outputs.probability));
  await writeAtomically(join(outputDir, names.stats), outputs.statsCsv);
  await writeAtomically(join(outputDir, names.table), outputs.tsv);
  if (outputs.annotated) {
    await writeAtomically(join(outputDir, names.annotated), new Uint8Array(outputs.annotated));
    await writeAtomically(join(outputDir, names.annotatedStats), outputs.annotatedStatsCsv);
  }
  for (const item of outputs.modelProbabilities) {
    await writeAtomically(join(outputDir, names[`prob_${item.variant}`]), new Uint8Array(item.buffer));
  }

  return {
    output: outputDir,
    files: names,
    count: outputs.summary.count,
    totalMl: outputs.summary.totalMl,
    maskVoxels: outputs.summary.maskVoxels,
    regions: outputs.summary.regions,
    provenance: {
      ...run.provenance,
      package: packageJson.name,
      version: packageJson.version,
      executionProvider: 'cpu',
      threads: resolvedThreads,
      onnxruntime: ort.env.versions.node,
      mode: resolvedMode,
    },
  };
}
