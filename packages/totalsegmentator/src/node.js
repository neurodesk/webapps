// Node.js API for the TotalSegmentator standalone CLI (ONNX Runtime Node on CPU).
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createModelCache, offlineByDefault, probeOnnxRuntime, resolveThreads, sha256Bytes as sha256 } from '@neurodesk/node-drivers/models';
import { fetchBytesWithRetry } from '@neurodesk/webapp-components/fetch';
import packageJson from '../package.json' with { type: 'json' };
import { MODELS, resolveTaskPlan } from './models.js';
import { readNiftiVolume } from './nifti.js';
import { MAX_INPUT_VOXELS, segmentVolume, validatePlanMemory } from './pipeline.js';
import { segmentationResults } from './results.js';

// Set before loading the native library, including direct users of the Node API.
process.env.ORT_DISABLE_TELEMETRY ??= '1';
const ort = await import('onnxruntime-node');

export const MODEL_ASSETS = Object.freeze([...MODELS]);

export { resolveThreads };

// Upper bound on decompressed NIfTI size (2 GiB) to block gzip bombs while fitting large 3D volumes.
const MAX_UNCOMPRESSED_NIFTI_BYTES = 2 * 1024 * 1024 * 1024;
const OUTPUT_LOCK_FILE = '.totalsegmentator.lock';

const MODEL_CACHE = createModelCache({
  app: 'totalsegmentator',
  envVar: 'NEURODESK_TOTALSEGMENTATOR_MODEL_DIR',
  assets: MODEL_ASSETS,
  fetchBytes: (url) => fetchBytesWithRetry(url, {}, { retryTransient: true, retries: 3 }),
});

// Named after the installed model set so a re-pinned model never meets a stale cached copy.
export const defaultCacheDir = () => MODEL_CACHE.defaultCacheDir();

const ensureAsset = (asset, opts) => MODEL_CACHE.ensureAsset(asset, opts);

export async function downloadModels({
  task = null,
  resolution,
  subset,
  cacheDir = defaultCacheDir(),
  offline = offlineByDefault(),
  onProgress = () => {},
} = {}) {
  if (typeof cacheDir !== 'string' || !cacheDir.trim()) {
    throw new Error('cacheDir must be a non-empty path.');
  }
  let selected = MODEL_ASSETS;
  if (task !== null && task !== undefined) {
    const plan = resolveTaskPlan({ task, resolution, subset });
    selected = plan.cropModel ? [plan.cropModel, ...plan.models] : [...plan.models];
  } else if (resolution !== undefined || subset !== undefined) {
    throw new Error('Options --resolution and --subset require --task.');
  }
  return MODEL_CACHE.downloadModels({ assets: selected, cacheDir, offline, onProgress });
}

export async function checkInstallation({ cacheDir } = {}) {
  if (cacheDir !== undefined && (typeof cacheDir !== 'string' || !cacheDir.trim())) {
    throw new Error('cacheDir must be a non-empty path.');
  }
  const { onnxRuntime, executionProvider } = await probeOnnxRuntime(ort);
  const modelDir = cacheDir ?? process.env.NEURODESK_TOTALSEGMENTATOR_MODEL_DIR;
  const models = modelDir ? await downloadModels({ cacheDir: modelDir, offline: true }) : null;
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

function decodeInputBytes(raw) {
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    try {
      return gunzipSync(raw, { maxOutputLength: MAX_UNCOMPRESSED_NIFTI_BYTES });
    } catch (error) {
      if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
        throw new Error('Compressed NIfTI input exceeds the maximum supported uncompressed size.');
      }
      throw new Error(`Corrupt or invalid gzipped NIfTI input: ${error?.message || String(error)}`);
    }
  }
  return raw;
}

async function claimOutputDirectory(directory) {
  let createdDir = false;
  try {
    const info = await stat(directory);
    if (!info.isDirectory()) {
      throw new Error(`Output path ${directory} exists and is not a directory.`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(directory, { recursive: true });
    createdDir = true;
  }

  const lockPath = join(directory, OUTPUT_LOCK_FILE);
  let handle;
  let lockAcquired = false;
  try {
    handle = await open(lockPath, 'wx');
    lockAcquired = true;
    await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`);
    await handle.close();
    handle = null;

    const entries = await readdir(directory);
    if (entries.length !== 1 || entries[0] !== OUTPUT_LOCK_FILE) {
      throw new Error(`Output directory ${directory} is not empty. Choose a new or empty directory.`);
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    if (lockAcquired) {
      await rm(lockPath, { force: true }).catch(() => {});
    }
    if (createdDir) {
      await rmdir(directory).catch(() => {});
    }
    if (error.code === 'EEXIST') {
      throw new Error(`Output directory ${directory} is already in use by another run or not empty. Choose a new or empty directory.`);
    }
    throw error;
  }

  return {
    lockPath,
    createdDir,
    async release(published) {
      await rm(lockPath, { force: true });
      if (createdDir && !published) {
        await rmdir(directory).catch(() => {});
      }
    },
  };
}

async function publishPair(directory, pairs) {
  const staged = pairs.map(([filename, bytes]) => ({
    finalPath: join(directory, filename),
    partialPath: join(directory, `.${filename}.${randomUUID()}.partial`),
    bytes,
  }));
  const published = [];
  try {
    for (const item of staged) {
      await writeFile(item.partialPath, item.bytes, { flag: 'wx' });
    }
    for (const item of staged) {
      await rename(item.partialPath, item.finalPath);
      published.push(item.finalPath);
    }
  } catch (error) {
    for (const path of published) {
      await rm(path, { force: true }).catch(() => {});
    }
    for (const item of staged) {
      await rm(item.partialPath, { force: true }).catch(() => {});
    }
    throw error;
  }
}

export async function segment({
  input,
  output,
  task = 'total',
  resolution,
  subset = 'all',
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineByDefault(),
  onProgress = () => {},
} = {}) {
  if (typeof input !== 'string' || !input.trim() || typeof output !== 'string' || !output.trim()) {
    throw new Error('An input image and an output directory are required.');
  }
  if (typeof cacheDir !== 'string' || !cacheDir.trim()) {
    throw new Error('cacheDir must be a non-empty path.');
  }
  const plan = resolveTaskPlan({ task, resolution, subset });
  const intraOpNumThreads = resolveThreads(threads);
  const destination = resolve(output);
  const claim = await claimOutputDirectory(destination);
  let published = false;

  try {
    const rawBytes = await readFile(input);
    const niftiBytes = decodeInputBytes(rawBytes);
    const volume = readNiftiVolume(niftiBytes, { maxVoxels: MAX_INPUT_VOXELS });
    validatePlanMemory({ dims: volume.dims, affine: volume.affine, models: plan.models, cropModel: plan.cropModel });

    const options = { cacheDir, offline, onProgress: (message) => onProgress(undefined, message) };
    const requiredModels = plan.cropModel ? [plan.cropModel, ...plan.models] : [...plan.models];
    // Verify or download every required model before computation so missing/corrupt files fail immediately.
    const modelPaths = new Map();
    for (const model of requiredModels) {
      modelPaths.set(model.id, await ensureAsset(model, options));
    }

    const sessionOptions = {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads,
      interOpNumThreads: 1,
    };

    const started = performance.now();
    const result = await segmentVolume({
      volume,
      task: plan.task.id,
      models: plan.models,
      cropModel: plan.cropModel,
      runModel: async (model, fn) => {
        const path = modelPaths.get(model.id) ?? await ensureAsset(model, options);
        const bytes = await readFile(path);
        if (bytes.length !== model.bytes || sha256(bytes) !== model.sha256) {
          throw new Error(`Cached ${model.filename} failed checksum verification.`);
        }
        const session = await ort.InferenceSession.create(bytes, sessionOptions);
        try {
          return await fn(async (tile) => {
            const tensor = new ort.Tensor('float32', tile, [1, 1, ...model.patch]);
            const outputs = await session.run({ [session.inputNames[0]]: tensor });
            return outputs[session.outputNames[0]].data;
          });
        } finally {
          await session.release();
        }
      },
      onProgress: ({ stage, part, totalParts, patch, totalPatches }) => {
        const base = Math.max(0, part - 1) / totalParts;
        const span = 1 / totalParts;
        const frac = totalPatches > 0 ? patch / totalPatches : 0;
        const verb = stage === 'crop' ? 'Locating trunk' : 'Segmenting';
        const suffix = totalParts > 1 ? ` · model ${part}/${totalParts} · patch ${patch}/${totalPatches}` : ` · patch ${patch}/${totalPatches}`;
        onProgress(base + span * frac, `${verb}${suffix}`);
      },
    });

    const built = segmentationResults({
      labels: result.labels,
      imageData: volume.data,
      dims: result.dims,
      affine: result.affine,
      header: volume.header,
      task: plan.task.id,
      modality: plan.task.modality,
    }, basename(input));

    const segFilename = `${built.segmentation.name}.gz`;
    const tableFilename = built.table.name;
    const segGzipped = gzipSync(built.segmentation.bytes);

    await publishPair(destination, [
      [segFilename, segGzipped],
      [tableFilename, built.table.text],
    ]);
    published = true;

    const totalMl = Math.round(built.rows.reduce((sum, row) => sum + row.ml, 0) * 100) / 100;
    return {
      output: destination,
      files: [segFilename, tableFilename],
      task: plan.task.id,
      resolution: plan.resolution,
      subset: plan.subset,
      structures: built.rows.length,
      totalMl,
      provenance: {
        app: `TotalSegmentator command line ${packageJson.version}`,
        models: requiredModels.map((m) => ({ id: m.id, file: m.filename, sha256: m.sha256 })),
        inference: 'ONNX Runtime Node',
        onnxruntime: ort.env.versions.node,
        executionProvider: 'cpu',
        threads: intraOpNumThreads,
        resampledShape: result.resampledShape,
        windows: result.windows,
        seconds: Math.round((performance.now() - started) / 100) / 10,
      },
    };
  } finally {
    await claim.release(published);
  }
}
