import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import * as ort from 'onnxruntime-node';
import { readVolume } from '@neurodesk/synthsr';
import { runSynthstrip } from '@neurodesk/synthstrip';
import { SYNTHSTRIP_MODEL, SYNTHSTRIP_NOCSF_MODEL } from '@neurodesk/synthstrip/model';
import { loadMindgrabCpu } from '@neurodesk/node-drivers/mindgrab';
import { createModelCache, offlineByDefault, probeOnnxRuntime, resolveThreads } from '@neurodesk/node-drivers/models';
import { assertNewOutput } from '@neurodesk/node-drivers/output-dir';
import mindgrabPackage from '@brainchop/core/package.json' with { type: 'json' };
import packageJson from '../package.json' with { type: 'json' };
import { runBet } from './bet.js';
import { betRuntime } from './bet-runtime.js';
import { runMindgrab } from './mindgrab.js';
import { outputNames, writeOutputs } from './outputs.js';

export const MODEL_ASSETS = Object.freeze([SYNTHSTRIP_MODEL, SYNTHSTRIP_NOCSF_MODEL]);
export const DEFAULT_METHOD = 'synthstrip';
const DEFAULT_FRACTIONAL_INTENSITY = 0.5;

const arrayBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

const MODEL_CACHE = createModelCache({
  app: 'brain-extraction',
  envVar: 'NEURODESK_BRAIN_EXTRACTION_MODEL_DIR',
  assets: MODEL_ASSETS,
});

// The MindGrab package this package pins, which the web app also serves.
const loadMindgrab = () => loadMindgrabCpu(import.meta.resolve('@brainchop/core/package.json'));

async function loadBetRuntime() {
  return betRuntime(await WebAssembly.compile(await readFile(new URL('../wasm/bet.wasm', import.meta.url))));
}

// What each --method runs. A method's models are verified before any computation.
const METHODS = {
  synthstrip: {
    // mri_synthstrip --no-csf: the same network with weights that leave the surrounding CSF out.
    models: ({ noCsf }) => [noCsf ? SYNTHSTRIP_NOCSF_MODEL : SYNTHSTRIP_MODEL],
    threaded: true,
    async extract({ volume, models: [model], threads, noCsf, onProgress }) {
      const asset = noCsf ? SYNTHSTRIP_NOCSF_MODEL : SYNTHSTRIP_MODEL;
      // Without the arena the T1 example peaks at 2.6 GB instead of 4.4 GB, at the same speed and mask.
      const sessionOptions = { executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads: threads, interOpNumThreads: 1, enableCpuMemArena: false };
      const result = await runSynthstrip({
        volume,
        loadModel: async () => ({ bytes: model, hash: asset.sha256 }),
        createSession: (bytes) => ort.InferenceSession.create(bytes, sessionOptions),
        Tensor: ort.Tensor,
        onProgress,
      });
      return { ...result, provenance: { ...result.provenance, csf: noCsf ? 'excluded' : 'included', model: asset.filename, inference: 'ONNX Runtime Node', onnxruntime: ort.env.versions.node, executionProvider: 'cpu', threads } };
    },
  },
  bet: {
    models: () => [],
    async extract({ volume, fractionalIntensity, onProgress }) {
      const result = runBet({ volume, runtime: await loadBetRuntime(), fractionalIntensity, onProgress });
      return { ...result, provenance: { ...result.provenance, runtime: 'WebAssembly, single-threaded' } };
    },
  },
  // The web app's CPU backend: the same modules, with the weights compiled in, and the same options.
  mindgrab: {
    models: () => [],
    async extract({ volume, onProgress }) {
      const { segment } = await loadMindgrab();
      const result = await runMindgrab({ volume, backend: 'cpu', runtime: { segment, version: mindgrabPackage.version }, onProgress });
      return { ...result, provenance: { ...result.provenance, runtime: 'WebAssembly with Node worker threads' } };
    },
  },
};

export function resolveMethod(value = DEFAULT_METHOD) {
  if (!Object.hasOwn(METHODS, value)) {
    const names = Object.keys(METHODS);
    throw new Error(`Method must be ${names.slice(0, -1).join(', ')} or ${names.at(-1)}, not "${value}".`);
  }
  return METHODS[value];
}

export function resolveFractionalIntensity(value, method) {
  if (value === undefined) return method === 'bet' ? DEFAULT_FRACTIONAL_INTENSITY : undefined;
  if (method !== 'bet') throw new Error('--fractional-intensity applies to --method bet only.');
  const fraction = typeof value === 'string' && /^(\d+\.?\d*|\.\d+)$/.test(value) ? Number(value) : value;
  if (typeof fraction !== 'number' || !(fraction >= 0 && fraction <= 1)) throw new Error(`Fractional intensity must be a number from 0 to 1, not "${value}".`);
  return fraction;
}

export { resolveThreads };

// Named after the installed set, so a re-pinned model never meets a stale cached copy.
export const defaultCacheDir = () => MODEL_CACHE.defaultCacheDir();

export async function downloadModels({ cacheDir = defaultCacheDir(), offline = offlineByDefault(), onProgress = () => {} } = {}) {
  return MODEL_CACHE.downloadModels({ cacheDir, offline, onProgress });
}

// Proves the BET module runs and retains the bright core of a smooth Gaussian phantom.
function betSmokeTest(runtime) {
  const size = 32;
  const data = Float32Array.from({ length: size ** 3 }, (_, i) => {
    const [x, y, z] = [i % size, Math.floor(i / size) % size, Math.floor(i / size ** 2)].map((c) => c - size / 2);
    return 100 * Math.exp(-(x * x + y * y + z * z) / 100);
  });
  const affine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  const { mask } = runBet({ volume: { dims: [size, size, size], affine, data }, runtime });
  if (data.some((value, index) => value > 90 && !mask.data[index])) throw new Error('BET WebAssembly check failed.');
  return mask.data.reduce((sum, value) => sum + value, 0);
}

export async function checkInstallation() {
  const { onnxRuntime, executionProvider } = await probeOnnxRuntime(ort);
  const betVoxels = betSmokeTest(await loadBetRuntime());
  const mindgrab = await loadMindgrab();
  const models = process.env.NEURODESK_BRAIN_EXTRACTION_MODEL_DIR ? await downloadModels({ offline: true }) : null;
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    onnxRuntime,
    executionProvider,
    betSmokeTestVoxels: betVoxels,
    mindgrab: mindgrab.version,
    ...(models ? { models } : {}),
  };
}

// Publishes the brain and mask together into a directory this run alone owns: an exclusively
// created lock in an otherwise empty directory keeps two runs from interleaving their files,
// and both files are staged before either is renamed into place.
async function publish(directory, files) {
  await mkdir(directory, { recursive: true });
  const lock = join(directory, '.brain-extraction.lock');
  try {
    await writeFile(lock, '', { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Another brain-extraction run is writing to ${directory}. Choose a new or empty directory.`);
    throw error;
  }
  const staged = Object.entries(files).map(([name, bytes]) => ({ path: join(directory, name), partial: join(directory, `${name}.${randomUUID()}.partial`), bytes }));
  try {
    const entries = await readdir(directory);
    if (entries.length !== 1) throw new Error(`Output directory ${directory} is not empty. Choose a new or empty directory.`);
    for (const { partial, bytes } of staged) await writeFile(partial, bytes, { flag: 'wx' });
    for (const { partial, path } of staged) await rename(partial, path);
  } finally {
    for (const { partial } of staged) await rm(partial, { force: true });
    await rm(lock, { force: true });
  }
}

export async function extract({
  input,
  output,
  method: methodName = DEFAULT_METHOD,
  fractionalIntensity,
  threads,
  noCsf = false,
  cacheDir = defaultCacheDir(),
  offline = offlineByDefault(),
  onProgress = () => {},
} = {}) {
  if (!input || !output) throw new Error('An input image and an output directory are required.');
  const method = resolveMethod(methodName);
  const fraction = resolveFractionalIntensity(fractionalIntensity, methodName);
  if (!method.threaded && threads !== undefined) throw new Error('--threads applies to --method synthstrip only.');
  if (noCsf && methodName !== 'synthstrip') throw new Error('--no-csf applies to --method synthstrip only.');
  const intraOpNumThreads = method.threaded ? resolveThreads(threads) : undefined;
  const destination = resolve(output);
  await assertNewOutput(destination);
  const volume = readVolume(arrayBuffer(await readFile(input)));
  const models = [];
  for (const asset of method.models({ noCsf })) models.push(await MODEL_CACHE.loadAsset(asset, { cacheDir, offline, onProgress: (message) => onProgress(undefined, message) }));
  const started = performance.now();
  const result = await method.extract({ volume, models, threads: intraOpNumThreads, fractionalIntensity: fraction, noCsf, onProgress });
  const names = outputNames(basename(input), methodName, { noCsf });
  const files = writeOutputs(result);
  await publish(destination, { [names.brain]: new Uint8Array(files.brain), [names.mask]: new Uint8Array(files.mask) });
  return {
    output: destination,
    files: [names.brain, names.mask],
    maskVoxels: result.mask.data.reduce((sum, value) => sum + value, 0),
    provenance: {
      app: `brain-extraction command line ${packageJson.version}`,
      ...result.provenance,
      method: methodName,
      ...(noCsf ? { noCsf } : {}),
      seconds: Math.round((performance.now() - started) / 100) / 10,
    },
  };
}
