// Node.js driver for @neurodesk/brats-preprocess: offline verified asset cache for SRI24 and
// SynthStrip, single-threaded Greedy WASM registration/reslicing, and CPU skull stripping
// (SynthStrip, BET, MindGrab).
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import * as ort from 'onnxruntime-node';
import { registerMultichannelAffineGreedy, resliceAffineGreedy } from '@neurodesk/greedy';
import { loadGreedySingleThread } from '@neurodesk/greedy/single';
import { runSynthstrip } from '@neurodesk/synthstrip';
import { SYNTHSTRIP_MODEL } from '@neurodesk/synthstrip/model';
import { runBet } from '@neurodesk/brain-extraction/bet';
import { betRuntime } from '@neurodesk/brain-extraction/bet-runtime';
import { runMindgrab } from '@neurodesk/brain-extraction/mindgrab';
import { loadMindgrabCpu } from '@neurodesk/node-drivers/mindgrab';
import mindgrabPackage from '@brainchop/core/package.json' with { type: 'json' };
import { SRI24_TEMPLATE } from './template.js';
import { readNativeNifti } from './nifti.js';
import { backprojectLabelsNearest, backprojectProbabilities, preprocessForBrats } from './pipeline.js';

export function readNativeNiftiNode(bytes, label = 'volume.nii') {
  return readNativeNifti(bytes, { label, decompress: (buf) => gunzipSync(buf) });
}

export const PREPROCESS_ASSETS = Object.freeze([
  Object.freeze({ id: 'sri24-template', ...SRI24_TEMPLATE }),
  Object.freeze({ id: 'synthstrip', ...SYNTHSTRIP_MODEL }),
]);

let cachedGreedyApi = null;
let cachedBetRuntime = null;
let cachedMindgrab = null;

async function getGreedyApi() {
  cachedGreedyApi ??= await loadGreedySingleThread();
  return cachedGreedyApi;
}

async function getBetRuntime() {
  if (!cachedBetRuntime) {
    const betWasmUrl = new URL('../wasm/bet.wasm', import.meta.resolve('@neurodesk/brain-extraction/bet'));
    cachedBetRuntime = betRuntime(await WebAssembly.compile(await readFile(betWasmUrl)));
  }
  return cachedBetRuntime;
}

async function getMindgrab() {
  cachedMindgrab ??= await loadMindgrabCpu(import.meta.resolve('@brainchop/core/package.json'));
  return cachedMindgrab;
}

export async function verifyAssetFile(filePath, asset) {
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of createReadStream(filePath)) {
      size += chunk.length;
      hash.update(chunk);
    }
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (size !== asset.bytes || hash.digest('hex') !== asset.sha256) {
    throw new Error(`${asset.filename} failed checksum verification: ${filePath}`);
  }
  return true;
}

export async function ensurePreprocessAsset(asset, { cacheDir, offline = false, onProgress = () => {}, signal } = {}) {
  signal?.throwIfAborted();
  const dir = resolve(cacheDir);
  const dest = join(dir, asset.filename);
  if (await verifyAssetFile(dest, asset)) return dest;
  if (offline) {
    throw new Error(
      `${asset.filename} is missing from offline model directory ${dir}. Run "download-models" while online.`,
    );
  }
  await mkdir(dir, { recursive: true });
  onProgress(`Downloading ${asset.filename} (${(asset.bytes / 1e6).toFixed(1)} MB)`);
  const response = await fetch(asset.url, { signal });
  if (!response.ok || !response.body) {
    throw new Error(`Download ${asset.filename}: HTTP ${response.status}`);
  }
  const tmp = join(dir, `.${asset.filename}.${randomUUID()}.part`);
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(tmp));
    await verifyAssetFile(tmp, asset);
    await rename(tmp, dest);
    return dest;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function downloadPreprocessAssets({ cacheDir, onProgress = () => {}, signal } = {}) {
  const paths = [];
  for (const asset of PREPROCESS_ASSETS) {
    paths.push(await ensurePreprocessAsset(asset, { cacheDir, offline: false, onProgress, signal }));
  }
  return paths;
}

const execFileAsync = promisify(execFile);

const MINDGRAB_PROBE_SOURCE = `
import { parentPort, workerData } from 'node:worker_threads';
try {
  if (typeof navigator !== 'undefined') {
    Object.defineProperty(navigator, 'hardwareConcurrency', { value: 1, configurable: true });
  }
  const { default: createModule } = await import(workerData.moduleUrl);
  if (typeof createModule !== 'function') {
    throw new Error('brainchop-mindgrab.js does not export a default module factory');
  }
  const mod = await createModule({
    noInitialRun: true,
    thisProgram: 'brainchop-mindgrab',
    print: () => {},
    printErr: () => {},
  });
  if (!mod?.FS || typeof mod.callMain !== 'function') {
    throw new Error('brainchop-mindgrab module did not expose FS/callMain');
  }
  parentPort.postMessage({ ok: true });
} catch (error) {
  parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
`;

function probeMindgrabModuleInWorker(moduleUrl, timeoutMs = 30_000) {
  return new Promise((resolveProbe, rejectProbe) => {
    const worker = new Worker(MINDGRAB_PROBE_SOURCE, {
      eval: true,
      workerData: { moduleUrl },
    });
    let settled = false;
    const finish = async (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      await worker.terminate().catch(() => {});
      if (err) rejectProbe(err);
      else resolveProbe();
    };
    const timer = setTimeout(() => {
      void finish(new Error(`MindGrab runtime probe timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    worker.on('message', (msg) => {
      if (msg?.ok) void finish(null);
      else void finish(new Error(msg?.error || 'MindGrab runtime probe failed'));
    });
    worker.on('error', (err) => void finish(err));
    worker.on('exit', (code) => {
      if (!settled) void finish(new Error(`MindGrab runtime probe exited prematurely with code ${code}`));
    });
  });
}

export async function checkPreprocessRuntimes() {
  const runtimes = [];

  try {
    await getGreedyApi();
    runtimes.push({ id: 'greedy', present: true });
  } catch (error) {
    runtimes.push({ id: 'greedy', present: false, error: error instanceof Error ? error.message : String(error) });
  }

  try {
    await getBetRuntime();
    runtimes.push({ id: 'bet', present: true });
  } catch (error) {
    runtimes.push({ id: 'bet', present: false, error: error instanceof Error ? error.message : String(error) });
  }

  try {
    const pkgUrl = import.meta.resolve('@brainchop/core/package.json');
    const driverUrl = import.meta.resolve('@neurodesk/node-drivers/mindgrab');
    const workerUrl = new URL('./mindgrab-worker.js', driverUrl);
    const workerBytes = await readFile(workerUrl);
    if (!workerBytes.byteLength) throw new Error('mindgrab-worker.js is empty');
    await execFileAsync(process.execPath, ['--check', fileURLToPath(workerUrl)], { timeout: 15_000 });
    await getMindgrab();
    const jsUrl = new URL('dist/brainchop-mindgrab.js', pkgUrl);
    const jsBytes = await readFile(jsUrl);
    const wasmBytes = await readFile(new URL('dist/brainchop-mindgrab.wasm', pkgUrl));
    if (!jsBytes.byteLength) throw new Error('brainchop-mindgrab.js is empty');
    if (!WebAssembly.validate(wasmBytes)) throw new Error('brainchop-mindgrab.wasm is not valid WebAssembly');
    await WebAssembly.compile(wasmBytes);
    await probeMindgrabModuleInWorker(jsUrl.href);
    runtimes.push({ id: 'mindgrab', present: true });
  } catch (error) {
    runtimes.push({ id: 'mindgrab', present: false, error: error instanceof Error ? error.message : String(error) });
  }

  return runtimes;
}

export async function checkPreprocessAssets({ cacheDir } = {}) {
  const dir = resolve(cacheDir);
  const assets = [];
  for (const asset of PREPROCESS_ASSETS) {
    let ok = false;
    let errorMessage = null;
    try {
      ok = await verifyAssetFile(join(dir, asset.filename), asset);
    } catch (error) {
      ok = false;
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    assets.push({
      id: asset.id,
      filename: asset.filename,
      present: ok,
      ...(errorMessage ? { error: errorMessage } : {}),
    });
  }
  return assets;
}

async function extractBrainNode({ volume, method, threads, cacheDir, offline, onProgress, onLog, signal }) {
  signal?.throwIfAborted();
  if (method === 'synthstrip') {
    const modelPath = await ensurePreprocessAsset(SYNTHSTRIP_MODEL, { cacheDir, offline, onProgress: (m) => onProgress(0, m), signal });
    const modelBytes = await readFile(modelPath);
    const numThreads = threads || Math.max(1, availableParallelism());
    // Disable CPU memory arena to match @neurodesk/brain-extraction (2.6 GB vs 4.4 GB peak).
    const sessionOptions = {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: numThreads,
      interOpNumThreads: 1,
      enableCpuMemArena: false,
    };
    return runSynthstrip({
      volume,
      loadModel: async () => ({ bytes: modelBytes, hash: SYNTHSTRIP_MODEL.sha256 }),
      createSession: (bytes) => ort.InferenceSession.create(bytes, sessionOptions),
      Tensor: ort.Tensor,
      onProgress,
    });
  }
  if (method === 'bet') {
    const runtime = await getBetRuntime();
    return runBet({ volume, runtime, fractionalIntensity: 0.5, onProgress });
  }
  if (method === 'mindgrab') {
    const { segment } = await getMindgrab();
    return runMindgrab({
      volume,
      backend: 'cpu',
      runtime: { segment, version: mindgrabPackage.version },
      onProgress,
      onLog,
    });
  }
  throw new Error(`Unsupported skull-strip method "${method}".`);
}

function makeGreedyCallbacks(api) {
  return {
    registerRigid: async ({ fixed, moving, movingMask = null, metric, iterations, imageCenters, initial }) =>
      registerMultichannelAffineGreedy({
        api,
        channels: [{ fixed, moving }],
        movingMask,
        dof: 6,
        metric,
        iterations,
        imageCenters,
        initial,
      }),
    resliceAffine: async ({ fixed, moving, matrix, interpolation, fill }) =>
      resliceAffineGreedy({ api, fixed, moving, matrix, interpolation, fill }),
  };
}

/** Run BraTS/SRI24 preprocessing in Node using bundled/cached assets. */
export async function preprocessForBratsNode({
  volumes,
  roles,
  mode = 'auto',
  skullStrip = 'synthstrip',
  threads,
  cacheDir,
  offline = false,
  onProgress = () => {},
  onLog = () => {},
  signal,
}) {
  let templateNii = null;
  let greedy = null;
  const ensureReady = async () => {
    if (!greedy) {
      const api = await getGreedyApi();
      greedy = makeGreedyCallbacks(api);
    }
    if (!templateNii) {
      const tplPath = await ensurePreprocessAsset(SRI24_TEMPLATE, {
        cacheDir,
        offline,
        onProgress: (m) => onProgress(0, m),
        signal,
      });
      const gz = await readFile(tplPath);
      const raw = gz.length >= 2 && gz[0] === 0x1f && gz[1] === 0x8b ? gunzipSync(gz) : gz;
      templateNii = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    }
  };

  // Lazy load Greedy + SRI24 only if decidePreprocessing determines preprocessing must run.
  const { decidePreprocessing } = await import('./detect.js');
  const activeRoles = (roles ?? Object.keys(volumes)).filter((r) => Boolean(volumes[r]));
  const selected = Object.fromEntries(activeRoles.map((r) => [r, volumes[r]]));
  const decision = decidePreprocessing({ volumes: selected, mode, skullStrip });
  if (decision.run) {
    await ensureReady();
  }

  return preprocessForBrats({
    volumes: selected,
    roles: activeRoles,
    mode,
    skullStrip,
    decision,
    templateNii,
    registerRigid: greedy?.registerRigid,
    resliceAffine: greedy?.resliceAffine,
    extractBrain: ({ volume, method, onProgress: p, onLog: l }) =>
      extractBrainNode({ volume, method, threads, cacheDir, offline, onProgress: p, onLog: l, signal }),
    onProgress,
    onLog,
    signal,
  });
}

export async function backprojectProbabilitiesNode({
  channels,
  atlasDims,
  atlasAffine,
  nativeCentreNii,
  centerToAtlasMatrix,
  signal,
}) {
  const api = await getGreedyApi();
  const { resliceAffine } = makeGreedyCallbacks(api);
  return backprojectProbabilities({
    channels,
    atlasDims,
    atlasAffine,
    nativeCentreNii,
    centerToAtlasMatrix,
    resliceAffine,
    signal,
  });
}

export async function backprojectLabelsNode({
  labels,
  atlasDims,
  atlasAffine,
  nativeCentreNii,
  centerToAtlasMatrix,
  signal,
}) {
  const api = await getGreedyApi();
  const { resliceAffine } = makeGreedyCallbacks(api);
  return backprojectLabelsNearest({
    labels,
    atlasDims,
    atlasAffine,
    nativeCentreNii,
    centerToAtlasMatrix,
    resliceAffine,
    signal,
  });
}
