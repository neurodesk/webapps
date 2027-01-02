// BISON in Node: the pinned WebAssembly builds the web app runs (antsRegistration, DenoiseImage,
// Greedy, niimath) and onnxruntime-node for the forest.
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { probeOnnxRuntime, resolveThreads } from '@neurodesk/node-drivers/models';
import { runNiimath } from '@neurodesk/node-drivers/niimath';
import { assertNewOutput, writeAtomically } from '@neurodesk/node-drivers/output-dir';
import createNiimath from '@niivue/niimath/niimath.js';
import { createFloat32Nifti, createNiftiHeaderFromVolume } from '@neurodesk/webapp-components/file-io/nifti';
import { MODES } from './features.js';
import { assetDirectory, defaultCacheDir, loadNodeAssets } from './node-assets.js';
import { createDenoiser, createGreedy, createRegistration } from './node-workers.js';
import { modeFor, runBison } from './pipeline.js';

// Set before loading the native library, including direct users of the Node API.
process.env.ORT_DISABLE_TELEMETRY ??= '1';
const ort = await import('onnxruntime-node');

export { resolveThreads };

export function nodeDrivers({ onLog, threads } = {}) {
  return {
    // Each instance runs in its own worker thread and ends with its stage, which frees its heap.
    // The registration log reaches onLog through run()'s result, so the worker does not forward it.
    createRegistration: () => createRegistration(),
    createDenoiser: () => createDenoiser({ onLog }),
    createGreedy: () => createGreedy(),
    niimath: (args, files) => runNiimath(createNiimath, args, files),
    ort,
    sessionOptions: { executionProviders: ['cpu'], intraOpNumThreads: resolveThreads(threads), interOpNumThreads: 1 },
  };
}

/**
 * Segments a T1 (and optional FLAIR) file into `output`.
 * @returns {Promise<{ output: string, mode: string, files: string[], volumes: object[], volumePol: object, timings: object }>}
 */
export async function segment({ t1, flair = null, output, assetDir, cacheDir, offline, threads, onProgress = () => {}, onLog, checkpoint, signal } = {}) {
  if (!output) throw new Error('An output directory is required.');
  const mode = modeFor({ t1, flair });
  const destination = resolve(output);
  await assertNewOutput(destination);
  const assets = await loadNodeAssets({ modes: [mode], assetDir, cacheDir, offline, onProgress });
  const inputs = { t1: await readFile(t1), flair: flair ? await readFile(flair) : null, t1Name: basename(t1) };
  const result = await runBison(inputs, nodeDrivers({ onLog, threads }), assets, { onProgress, onLog, checkpoint, signal });
  await mkdir(destination, { recursive: true });
  for (const file of result.files) await writeAtomically(join(destination, file.name), file.bytes);
  return { ...result, output: destination, files: result.files.map((file) => file.name) };
}

/**
 * Verifies every asset of both modes: from the asset directory, else from the cache, downloading
 * what is missing unless offline.
 */
export async function downloadModels({ assetDir, cacheDir = defaultCacheDir(), offline = process.env.NEURODESK_OFFLINE === '1', onProgress } = {}) {
  const dir = assetDirectory(assetDir);
  const assets = await loadNodeAssets({ modes: Object.keys(MODES), assetDir: dir, cacheDir, offline, onProgress });
  return { directory: resolve(dir ?? cacheDir), count: assets.size };
}

/** Starts each runtime once: the registration kernel, the denoise module, Greedy, niimath and ONNX Runtime. */
export async function checkInstallation() {
  for (const create of [createRegistration, createDenoiser, createGreedy]) {
    const instance = await create();
    await instance.dispose();
  }
  const header = createNiftiHeaderFromVolume({ hdr: { dims: [3, 2, 2, 2, 1, 1, 1, 1], pixDims: [1, 1, 1, 1, 1, 1, 1, 1], affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] } });
  const image = new Uint8Array(createFloat32Nifti(Float32Array.from({ length: 8 }, (_, k) => k), header));
  const { outputs } = await runNiimath(createNiimath, ['in.nii', '-add', '1', 'out.nii.gz', '-odt', 'float'], { inputs: { 'in.nii': image }, outputs: ['out.nii.gz'] });
  if (!outputs['out.nii.gz']?.length) throw new Error('niimath check failed.');
  const { onnxRuntime, executionProvider } = await probeOnnxRuntime(ort);
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    onnxRuntime,
    executionProvider,
  };
}
