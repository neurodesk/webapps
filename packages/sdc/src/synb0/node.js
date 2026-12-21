// SPDX-License-Identifier: Apache-2.0
// The Node runtimes of the Synb0-DisCo pipeline (synb0/pipeline.js): N4 and greedy in worker
// threads (the single-threaded builds a browser runs), MindGrab's CPU modules, ONNX Runtime for
// Node, @neurodesk/pepolar's single-threaded WebAssembly and zlib.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { loadMindgrabCpu } from '@neurodesk/node-drivers/mindgrab';
import { runPepolar } from '@neurodesk/pepolar';
import { runGreedy, runN4Weighted } from '../syn/node.js';
import { NOT_HOSTED, SYNB0_ASSETS, SYNB0_BASE_URL } from './assets.js';
import { correctSynb0 } from './pipeline.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Loads pepolar's single-threaded module (pnpm --filter @neurodesk/pepolar build:wasm builds it). */
async function loadPepolarSingle() {
  const directory = new URL('../wasm/single/', import.meta.resolve('@neurodesk/pepolar'));
  const glue = await import(new URL('pepolar_wasm.js', directory).href).catch(() => {
    throw new Error('packages/pepolar/wasm/single is missing: run pnpm --filter @neurodesk/pepolar build:wasm.');
  });
  glue.initSync({ module: await readFile(new URL('pepolar_wasm_bg.wasm', directory)) });
  return glue;
}

/**
 * The runtime correctSynb0 takes, in Node.
 * @param {{ threads?: number }} [options] ONNX Runtime's threads (default: all cores, at most 8)
 */
export async function nodeRuntime({ threads = Math.min(8, availableParallelism()) } = {}) {
  let mindgrab = null;
  let pepolar = null;
  let ort = null;
  return {
    gzip: (bytes) => gzipSync(bytes, { level: 6 }),
    n4T1: (image, weight, options) => runN4Weighted(image, weight, options),
    greedy: runGreedy,
    async mindgrab(image, { signal } = {}) {
      mindgrab ??= await loadMindgrabCpu(import.meta.resolve('@brainchop/core/package.json'));
      const result = await mindgrab.segment(image, { model: 'mindgrab', mask: true, gzipOutput: true, signal });
      if (!result?.mask) throw new Error('MindGrab returned no brain mask.');
      return new Uint8Array(result.mask);
    },
    async infer({ model, input, shape }, { signal } = {}) {
      signal?.throwIfAborted();
      ort ??= await import('onnxruntime-node');
      const session = await ort.InferenceSession.create(model, { intraOpNumThreads: threads, interOpNumThreads: 1 });
      try {
        const outputs = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, shape) });
        return Float32Array.from(outputs[session.outputNames[0]].data);
      } finally {
        await session.release();
      }
    },
    async pepolar({ image, acqparams, options }, { signal, onLog } = {}) {
      signal?.throwIfAborted();
      pepolar ??= await loadPepolarSingle();
      return runPepolar({ api: pepolar, image, acqparams, options, onLog });
    },
  };
}

/** The files' directory: NEURODESK_SDC_SYNB0_DIR, else a cache. */
export function defaultAssetDirectory() {
  if (process.env.NEURODESK_SDC_SYNB0_DIR) return resolve(process.env.NEURODESK_SDC_SYNB0_DIR);
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'neurodesk', 'sdc', 'synb0');
}

/**
 * Reads the pinned files from `directory`, downloading each missing or changed one unless
 * `offline` or the files are not hosted yet (SYNB0_BASE_URL is null).
 */
export async function readAssets({ directory = defaultAssetDirectory(), offline = process.env.NEURODESK_OFFLINE === '1', onProgress } = {}) {
  const assets = {};
  for (const [name, { sha256: expected }] of Object.entries(SYNB0_ASSETS)) {
    const path = join(directory, name);
    const cached = await readFile(path).catch(() => null);
    if (cached && sha256(cached) === expected) {
      assets[name] = new Uint8Array(cached.buffer, cached.byteOffset, cached.byteLength);
      continue;
    }
    if (cached) throw new Error(`${name} in ${directory} is not the pinned file.`);
    if (!SYNB0_BASE_URL) throw new Error(`${NOT_HOSTED} ${name} is not in ${directory}.`);
    if (offline) throw new Error(`${name} is missing from ${directory}, and downloads are off (NEURODESK_OFFLINE=1).`);
    onProgress?.(`Downloading ${name}`);
    const response = await fetch(new URL(name, SYNB0_BASE_URL));
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (sha256(bytes) !== expected) throw new Error(`${name}: the download does not match its pinned SHA-256.`);
    await mkdir(directory, { recursive: true });
    await writeFile(`${path}.partial`, bytes);
    await rename(`${path}.partial`, path);
    assets[name] = bytes;
  }
  return assets;
}

/** Corrects one DWI series from files and writes the derivatives into a new or empty directory. */
export async function correctFiles({ dwi, bval, bvec, json = null, t1w, t1wMask = null, assets, output, phaseEncodingDirection, totalReadoutTime, threads, signal, onProgress, runtime } = {}) {
  if (!dwi || !bval || !bvec || !t1w || !output) throw new Error('A DWI series with its bval and bvec, a T1w and an output directory are required.');
  const destination = resolve(output);
  try {
    if ((await readdir(destination)).length) throw new Error(`Output directory ${destination} is not empty.`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const read = async (path) => (path ? new Uint8Array(await readFile(path)) : null);
  const result = await correctSynb0({
    dwi: await read(dwi),
    bval: await readFile(bval, 'utf8'),
    bvec: await readFile(bvec, 'utf8'),
    sidecar: json ? JSON.parse(await readFile(json, 'utf8')) : null,
    fileName: basename(dwi),
    t1w: await read(t1w),
    t1wMask: await read(t1wMask),
    phaseEncodingDirection,
    totalReadoutTime,
    assets: await readAssets({ directory: assets, onProgress }),
    runtime: runtime ?? (await nodeRuntime({ threads })),
    signal,
    onProgress,
  });
  await mkdir(destination, { recursive: true });
  for (const [name, bytes] of Object.entries(result.files)) await writeFile(join(destination, name), bytes, { flag: 'wx' });
  return { ...result, output: destination };
}
