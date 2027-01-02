// Shared pinned model cache, SHA-256 verification, offline/env guards, thread sizing,
// and single canonical ONNX Runtime CPU identity probe (zero external dependencies).
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { writeAtomically } from './output-dir.js';

// Single canonical one-node ONNX graph (Identity, float32[1], opset 13) proving the native CPU runtime executes.
export const IDENTITY_MODEL = Buffer.from(
  'CAc6NwoQCgF4EgF5IghJZGVudGl0eRIBZ1oPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAFCAhAN',
  'base64',
);

export const sha256Bytes = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function sha256File(filePath) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(filePath)) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, sha256: hash.digest('hex') };
}

/**
 * Deterministic digest of a set of `{ filename, sha256 }` (or `{ name, sha256 }`) manifest assets.
 */
export function installedSha256(assets) {
  const entries = assets
    .map((asset) => [asset.filename ?? asset.name, asset.sha256])
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256Bytes(JSON.stringify(Object.fromEntries(entries)));
}

export const offlineByDefault = () => process.env.NEURODESK_OFFLINE === '1';

/**
 * Resolves the default cache directory for an app's pinned models:
 * honors `process.env[envVar]` when set and non-empty, otherwise
 * `$XDG_CACHE_HOME/neurodesk/<app>[/<tag>]` (default `~/.cache/neurodesk/<app>[/<tag>]`).
 */
export function defaultCacheDir({
  app,
  envVar = null,
  revision = null,
  assets = null,
  digestLength = 16,
  trimEnv = false,
  strictEnv = false,
} = {}) {
  if (envVar) {
    const raw = process.env[envVar];
    if (strictEnv && raw !== undefined) {
      if (typeof raw !== 'string' || !raw.trim()) {
        throw new Error(`${envVar} must be a non-empty string`);
      }
      return trimEnv ? raw.trim() : raw;
    }
    if (trimEnv) {
      if (raw !== undefined && raw.trim()) return raw.trim();
    } else if (raw) {
      return raw;
    }
  }
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  const tag = revision !== null
    ? revision
    : (assets ? installedSha256(assets).slice(0, digestLength) : 'default');
  return tag ? join(cache, 'neurodesk', app, tag) : join(cache, 'neurodesk', app);
}

/**
 * Validates and resolves a CPU thread count from a CLI option, `SLURM_CPUS_PER_TASK`,
 * or `os.availableParallelism()`.
 */
export function resolveThreads(
  value = process.env.SLURM_CPUS_PER_TASK || availableParallelism(),
  { flag = null, allowTrim = true } = {},
) {
  let threads = value;
  if (typeof value === 'string') {
    const candidate = allowTrim ? value.trim() : value;
    if (/^[1-9]\d*$/.test(candidate)) {
      threads = Number(candidate);
    } else {
      threads = NaN;
    }
  }
  if (!Number.isSafeInteger(threads) || threads < 1) {
    if (flag) {
      throw new Error(`${flag} must be a positive integer, got '${value}'.`);
    }
    throw new Error(`Threads must be a positive integer, not "${value}".`);
  }
  return threads;
}

/**
 * Verifies a cached file's byte length and SHA-256 digest against a pinned manifest asset.
 * Returns `false` if the file does not exist (`ENOENT`), `true` if verified, and throws if corrupt.
 */
export async function verifyCachedAsset(
  filePath,
  asset,
  { stream = true, errorMessage = null } = {},
) {
  let size;
  let digest;
  try {
    if (stream) {
      const info = await sha256File(filePath);
      size = info.size;
      digest = info.sha256;
    } else {
      const bytes = await readFile(filePath);
      size = bytes.byteLength;
      digest = sha256Bytes(bytes);
    }
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (size !== asset.bytes || digest !== asset.sha256) {
    const label = asset.filename ?? asset.name;
    const message = errorMessage
      ? errorMessage(asset, filePath)
      : `Cached ${label} failed checksum verification. Delete ${filePath} and download it again.`;
    throw new Error(message);
  }
  return true;
}

async function fetchAssetBuffer(url, { filename, retries = 0, signal } = {}) {
  const maxAttempts = Math.max(1, 1 + retries);
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    signal?.throwIfAborted();
    try {
      const response = await fetch(url, signal ? { signal } : undefined);
      if (!response.ok) {
        const transient = response.status === 408 || response.status === 429 || response.status >= 500;
        const err = new Error(`Failed to download ${filename}: HTTP ${response.status}`);
        if (transient && attempt < maxAttempts) {
          lastError = err;
          continue;
        }
        throw err;
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (signal?.aborted || attempt >= maxAttempts) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Ensures one pinned model asset exists and passes byte-length + SHA-256 verification in `cacheDir`.
 * Returns either the verified file path (`returnBytes: false`, default) or the `Buffer` (`returnBytes: true`).
 */
export async function ensureModelAsset(
  asset,
  {
    cacheDir,
    offline = offlineByDefault(),
    tool = 'neurodesk',
    baseUrl = null,
    retries = 0,
    fetchBytes = null,
    streamDownload = false,
    onProgress = () => {},
    signal = undefined,
    returnBytes = false,
    localFilename = null,
    checksumErrorMessage = null,
    offlineErrorMessage = null,
    progressMessage = null,
  } = {},
) {
  signal?.throwIfAborted();
  const dir = resolve(cacheDir);
  const rawName = asset.filename ?? asset.name;
  const relName = localFilename ? localFilename(asset) : rawName;
  const filePath = join(dir, ...relName.split('/'));
  const verified = (bytes) => bytes.byteLength === asset.bytes && sha256Bytes(bytes) === asset.sha256;

  if (returnBytes) {
    let bytes;
    try {
      bytes = await readFile(filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (bytes) {
      if (!verified(bytes)) {
        const message = checksumErrorMessage
          ? checksumErrorMessage(asset, filePath)
          : `Cached ${rawName} failed checksum verification. Delete ${filePath} and download it again.`;
        throw new Error(message);
      }
      return bytes;
    }
  } else if (await verifyCachedAsset(filePath, asset, { stream: true, errorMessage: checksumErrorMessage })) {
    return filePath;
  }

  if (offline) {
    const message = offlineErrorMessage
      ? offlineErrorMessage(asset, cacheDir, dir, tool)
      : `${relName} is missing from the offline model directory ${cacheDir}. Run "${tool} download-models" while online, or reinstall the complete release.`;
    throw new Error(message);
  }

  const url = asset.url ?? (baseUrl ? new URL(rawName, baseUrl).href : null);
  if (!url) throw new Error(`Model asset ${rawName} has no pinned download URL.`);

  if (streamDownload && !returnBytes && !fetchBytes) {
    await mkdir(dirname(filePath), { recursive: true });
    onProgress?.(progressMessage ? progressMessage(asset) : `Downloading ${rawName} (${(asset.bytes / 1e6).toFixed(1)} MB)`);
    const response = await fetch(url, signal ? { signal } : undefined);
    if (!response.ok || !response.body) {
      throw new Error(`Download ${rawName}: HTTP ${response.status}`);
    }
    const tmp = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.part`);
    try {
      await pipeline(Readable.fromWeb(response.body), createWriteStream(tmp));
      await verifyCachedAsset(tmp, asset, { stream: true, errorMessage: checksumErrorMessage });
      await rename(tmp, filePath);
      return filePath;
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  onProgress?.(progressMessage ? progressMessage(asset) : `Downloading ${relName}…`);
  const bytes = fetchBytes
    ? Buffer.from(await fetchBytes(url, asset, { signal }))
    : await fetchAssetBuffer(url, { filename: rawName, retries, signal });
  if (!verified(bytes)) {
    throw new Error(`${relName} download failed checksum verification.`);
  }
  await mkdir(dirname(filePath), { recursive: true });
  await writeAtomically(filePath, bytes);
  return returnBytes ? bytes : filePath;
}

/** Convenience alias returning the verified model `Buffer`. */
export function loadModelAsset(asset, options = {}) {
  return ensureModelAsset(asset, { ...options, returnBytes: true });
}

/**
 * Ensures all `assets` are present and verified in `cacheDir` and returns the standard summary object.
 */
export async function downloadModelAssets(assets, options = {}) {
  const { cacheDir } = options;
  for (const asset of assets) {
    await ensureModelAsset(asset, options);
  }
  return {
    directory: resolve(cacheDir),
    count: assets.length,
    installedSha256: installedSha256(assets),
  };
}

/**
 * Creates a bound model-cache helper for a package's pinned model manifest.
 */
export function createModelCache({
  app,
  tool = app,
  envVar = null,
  assets,
  revision = null,
  baseUrl = null,
  digestLength = 16,
  trimEnv = false,
  strictEnv = false,
  retries = 0,
  streamDownload = false,
  fetchBytes = null,
  localFilename = null,
  checksumErrorMessage = null,
  offlineErrorMessage = null,
  progressMessage = null,
} = {}) {
  const getCacheDir = () => defaultCacheDir({ app, envVar, revision, assets, digestLength, trimEnv, strictEnv });
  const baseOpts = {
    tool,
    baseUrl,
    retries,
    streamDownload,
    fetchBytes,
    localFilename,
    checksumErrorMessage,
    offlineErrorMessage,
    progressMessage,
  };

  return {
    defaultCacheDir: getCacheDir,
    installedSha256: (subset = assets) => installedSha256(subset),
    verifyAsset: (filePath, asset, opts) => verifyCachedAsset(filePath, asset, { errorMessage: checksumErrorMessage, ...opts }),
    ensureAsset: (asset, opts = {}) => ensureModelAsset(asset, {
      ...baseOpts,
      cacheDir: opts.cacheDir ?? getCacheDir(),
      offline: opts.offline ?? offlineByDefault(),
      ...opts,
      returnBytes: false,
    }),
    loadAsset: (asset, opts = {}) => ensureModelAsset(asset, {
      ...baseOpts,
      cacheDir: opts.cacheDir ?? getCacheDir(),
      offline: opts.offline ?? offlineByDefault(),
      ...opts,
      returnBytes: true,
    }),
    downloadModels: async ({
      assets: subset = assets,
      cacheDir = getCacheDir(),
      offline = offlineByDefault(),
      onProgress = () => {},
      signal = undefined,
    } = {}) => downloadModelAssets(subset, {
      ...baseOpts,
      cacheDir,
      offline,
      onProgress,
      signal,
    }),
  };
}

/**
 * Probes a caller-supplied `onnxruntime-node` module by running the single canonical
 * `IDENTITY_MODEL` graph (`float32[1](42) -> 42`) on the CPU execution provider.
 *
 * @param {object | (() => Promise<object>)} ortOrLoader imported `onnxruntime-node` module or async loader
 * @param {{ sessionOptions?: object }} [options]
 * @returns {Promise<{ onnxRuntime: string, executionProvider: 'cpu' }>}
 */
export async function probeOnnxRuntime(ortOrLoader, { sessionOptions = {} } = {}) {
  const ort = typeof ortOrLoader === 'function' ? await ortOrLoader() : ortOrLoader;
  const session = await ort.InferenceSession.create(IDENTITY_MODEL, {
    executionProviders: ['cpu'],
    ...sessionOptions,
  });
  const input = new ort.Tensor('float32', Float32Array.of(42), [1]);
  let result;
  let output;
  try {
    result = await session.run({ x: input });
    output = result.y.data[0];
  } finally {
    input.dispose?.();
    result?.y?.dispose?.();
    await session.release();
  }
  if (output !== 42) throw new Error('ONNX Runtime CPU check failed.');
  return {
    onnxRuntime: ort.env.versions.node,
    executionProvider: 'cpu',
  };
}
