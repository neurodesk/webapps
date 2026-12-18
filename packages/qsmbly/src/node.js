import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import manifest from '../model.manifest.json' with { type: 'json' };
import qsmxt from '../qsmxt.json' with { type: 'json' };
import examples from '../examples.manifest.json' with { type: 'json' };

export const MODEL_ASSETS = Object.freeze(manifest.assets);
export const QSMXT = qsmxt;
export const EXAMPLE_ASSETS = Object.freeze(examples.assets);

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const offlineByDefault = () => process.env.QSMBLY_OFFLINE === '1' || process.env.NEURODESK_OFFLINE === '1';

export function releasePlatform(platform = process.platform, arch = process.arch) {
  const id = { 'linux-x64': 'linux-x64', 'win32-x64': 'windows-x64', 'darwin-arm64': 'macos-arm64' }[`${platform}-${arch}`];
  if (!id) throw new Error(`QSMxT ${qsmxt.version} is not packaged for ${platform}-${arch}.`);
  return id;
}

export const nativeDirectory = () => join(PACKAGE_ROOT, 'native');

export function qsmxtExecutable(platform = releasePlatform()) {
  return join(nativeDirectory(), qsmxt.targets[platform].executables[0]);
}

export function defaultCacheDir() {
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(cache, 'neurodesk', 'qsmbly', 'models');
}

// The release's models/ directory (set by the launcher) is read first, so an offline model pack
// copied there is used; downloads go to the user cache, which is writable on every platform.
export function modelDirectories({ cacheDir = defaultCacheDir() } = {}) {
  const bundled = process.env.NEURODESK_QSMBLY_MODEL_DIR;
  return { search: [...new Set([bundled, cacheDir].filter(Boolean))], cacheDir };
}

// These audited commands cannot resolve model weights. Every other native command
// receives the complete registry, including QSMART and future processing commands.
const CONTROL_COMMANDS = new Set(['help', 'init', 'validate', 'dicom-convert', 'example', '--version', '-V']);

// Every hosted weight the pinned native resolver can fetch is checked at build time against
// its immutable registry source. Refuse an incomplete manifest before starting that binary.
export function nativeModelAssets() {
  const files = MODEL_ASSETS.map((asset) => asset.filename).sort();
  if (JSON.stringify(files) !== JSON.stringify([...QSMXT.weightFiles].sort())) {
    throw new Error('The model manifest does not cover every native QSMxT weight file. Install a complete QSMbly release.');
  }
  return MODEL_ASSETS;
}

async function fileSha256(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

async function findVerified(asset, search) {
  for (const directory of search) {
    const path = join(directory, asset.filename);
    const info = await stat(path).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (info && info.size === asset.bytes && (await fileSha256(path)) === asset.sha256) return path;
  }
  return null;
}

async function download(asset, cacheDir, onProgress) {
  onProgress(`Downloading ${asset.filename} (${Math.round(asset.bytes / 1e6)} MB)…`);
  const response = await fetch(asset.url);
  if (!response.ok || !response.body) throw new Error(`Failed to download ${asset.filename}: HTTP ${response.status}`);
  await mkdir(cacheDir, { recursive: true });
  const path = join(cacheDir, asset.filename);
  const partial = `${path}.${randomUUID()}.partial`;
  const hash = createHash('sha256');
  let bytes = 0;
  const measure = new Transform({
    transform(chunk, _encoding, done) {
      hash.update(chunk);
      bytes += chunk.length;
      done(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), measure, createWriteStream(partial, { flags: 'wx' }));
    if (bytes !== asset.bytes || hash.digest('hex') !== asset.sha256) {
      throw new Error(`${asset.filename} download failed checksum verification.`);
    }
    await rename(partial, path);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  return path;
}

/** Make every asset available, verified by size and SHA-256, downloading only what is missing. */
export async function ensureModels(assets, { cacheDir = defaultCacheDir(), offline = offlineByDefault(), onProgress = () => {} } = {}) {
  const { search } = modelDirectories({ cacheDir });
  const paths = [];
  for (const asset of assets) {
    let path = await findVerified(asset, search);
    if (!path) {
      if (offline) {
        throw new Error(`${asset.filename} (${asset.model}) is not in ${search.join(' or ')}. Run "qsmbly download-models" while online, or copy the model pack there.`);
      }
      path = await download(asset, cacheDir, onProgress);
    }
    paths.push(path);
  }
  return paths;
}

// Native QSMxT has no offline switch. Supply its complete hosted registry in one verified
// directory, so every local resolution succeeds and its mutable download fallback is unreachable.
export async function ensureNativeModelDirectory(assets, options = {}) {
  const { cacheDir = defaultCacheDir() } = options;
  const { search } = modelDirectories({ cacheDir });
  for (const directory of search) {
    const present = await Promise.all(assets.map((asset) => findVerified(asset, [directory])));
    if (present.every(Boolean)) return directory;
  }
  const paths = await ensureModels(assets, options);
  await mkdir(cacheDir, { recursive: true });
  for (const [index, path] of paths.entries()) {
    const destination = join(cacheDir, assets[index].filename);
    if (resolve(path) === resolve(destination)) continue;
    const partial = `${destination}.${randomUUID()}.partial`;
    try {
      await copyFile(path, partial);
      await rename(partial, destination);
    } finally {
      await rm(partial, { force: true });
    }
  }
  return cacheDir;
}

export async function downloadModels({ models, cacheDir = defaultCacheDir(), offline = offlineByDefault(), onProgress = () => {} } = {}) {
  const unknown = (models ?? []).filter((id) => !MODEL_ASSETS.some((asset) => asset.model === id));
  if (unknown.length) throw new Error(`Unknown model ${unknown.join(', ')}. Models: ${[...new Set(MODEL_ASSETS.map((asset) => asset.model))].join(', ')}.`);
  const assets = models?.length ? MODEL_ASSETS.filter((asset) => models.includes(asset.model)) : MODEL_ASSETS;
  await ensureModels(assets, { cacheDir, offline, onProgress });
  return { directory: resolve(cacheDir), count: assets.length, bytes: assets.reduce((sum, asset) => sum + asset.bytes, 0) };
}

export function qsmxtEnvironment({ modelDir = defaultCacheDir(), environment = process.env } = {}) {
  return { ...environment, QSM_MODEL_DIR: modelDir, QSM_MODEL_CACHE: modelDir, QSMXT_EXAMPLE_BASE_URL: examples.baseUrl };
}

export function qsmxtVersion(executable = qsmxtExecutable()) {
  const result = spawnSync(executable, ['--version'], { encoding: 'utf8' });
  if (result.error) throw new Error(`Cannot start QSMxT at ${executable}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(qsmxtFailure(result));
  return parseQsmxtVersion(result.stdout);
}

// Windows reports a native crash or a missing DLL as an NTSTATUS exit code
// (0xC0000135 when a DLL is missing) and often writes nothing to stderr.
export function qsmxtFailure({ status, signal, stderr }) {
  const exit = status === null
    ? `signal ${signal}`
    : `exit ${status} (0x${(status >>> 0).toString(16).toUpperCase().padStart(8, '0')})`;
  return `QSMxT --version failed (${exit}): ${stderr?.trim() || 'no output'}`;
}

export function parseQsmxtVersion(output) {
  const banner = /^qsmxt (\S+)(?: \((?:main|rev) ([0-9a-f]{40})\))?$/m.exec(output);
  const core = /^(?:qsm-core|QSM\.rs \(qsm-core\)): (\S+)/m.exec(output)?.[1];
  const deepLearning = /^deep-learning models: (\S+)$/m.exec(output)?.[1];
  return { version: banner?.[1], sourceCommit: banner?.[2], qsmCore: core, deepLearning: deepLearning === 'enabled' };
}

export async function checkInstallation() {
  const executable = qsmxtExecutable();
  const native = qsmxtVersion(executable);
  if (native.version !== qsmxt.version || native.qsmCore !== qsmxt.qsmCore || native.sourceCommit !== qsmxt.build.commit || !native.deepLearning) {
    throw new Error(`Expected QSMxT ${qsmxt.version} with qsm-core ${qsmxt.qsmCore} and deep learning, found ${JSON.stringify(native)}.`);
  }
  const { search, cacheDir } = modelDirectories();
  return {
    executable: process.execPath,
    node: process.version,
    onnxRuntime: null,
    qsmxt: { ...native, executable },
    models: { search, cacheDir, available: MODEL_ASSETS.length },
  };
}

// Classical QSM algorithms that never require deep-learning ONNX weights.
export const CLASSICAL_QSM_ALGORITHMS = new Set([
  'rts', 'ilsqr', 'tv', 'tkd', 'star', 'medi', 'tgv', 'fansi', 'ndi', 'nltv', 'l1qsm', 'whqsm', 'hdqsm', 'tsvd', 'tikhonov',
]);
const DISALLOWED_CLASSICAL_TOKENS = new Set([
  'xqsm', 'qsmnet', 'qsmnet-plus', 'nextqsm', 'deepqsm', 'autoqsm', 'bfrnet', 'hdbet', 'hd-bet', 'bet', 'synthstrip', 'nnunet', 'dl',
]);
const DISALLOWED_CLASSICAL_FLAGS = new Set([
  '--do-segmentation', '--do-analysis', '--do-chi-separation', '--do-r2primemap', '--auto-qsip',
]);

/**
 * Validate that a `qsmbly run --classical-only` invocation only requests classical algorithms
 * (no deep-learning masking, background removal, inversion, or segmentation).
 */
export function validateClassicalOnlyArgs(args, configText = '') {
  if (args[0] !== 'run') {
    throw new Error('--classical-only is only supported with the "run" command.');
  }
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const raw = rest[i];
    const [flag, eqVal] = raw.includes('=') ? raw.split(/=(.*)/s) : [raw, null];
    if (DISALLOWED_CLASSICAL_FLAGS.has(flag)) {
      throw new Error(`--classical-only forbids deep-learning flag "${flag}".`);
    }
    if (flag === '--qsm-algorithm' || flag === '--inversion' || flag === '--masking-algorithm' || flag === '--bfr-algorithm') {
      const value = (eqVal ?? rest[i + 1] ?? '').trim().toLowerCase();
      if (!value) throw new Error(`Missing value for ${flag}.`);
      if (DISALLOWED_CLASSICAL_TOKENS.has(value)) {
        throw new Error(`--classical-only forbids deep-learning method "${value}" on ${flag}.`);
      }
      if ((flag === '--qsm-algorithm' || flag === '--inversion') && !CLASSICAL_QSM_ALGORITHMS.has(value)) {
        throw new Error(`--classical-only only allows classical QSM algorithms (${[...CLASSICAL_QSM_ALGORITHMS].join(', ')}), got "${value}".`);
      }
      if (eqVal === null) i += 1;
    }
  }
  if (configText) {
    const lower = configText.toLowerCase();
    for (const bad of ['do_segmentation = true', 'do_chi_separation = true', 'do_r2primemap = true']) {
      if (lower.includes(bad)) {
        throw new Error(`--classical-only forbids "${bad}" in --config.`);
      }
    }
    for (const tok of DISALLOWED_CLASSICAL_TOKENS) {
      if (new RegExp(`["']${tok.replace('-', '\\-')}["']`).test(lower)) {
        throw new Error(`--classical-only forbids deep-learning method "${tok}" in --config.`);
      }
    }
  }
}

async function walkFiles(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return out;
    throw err;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** Discover standard QSMxT NIfTI artifacts under `outputDir` and write a schemaVersion 1 report. */
export async function writeQsmblyReport(outputDir, reportPath) {
  const files = (await walkFiles(outputDir)).sort();
  const artifacts = [];
  const classify = (file) => {
    const lower = file.toLowerCase();
    if (!lower.endsWith('.nii') && !lower.endsWith('.nii.gz')) return null;
    if (lower.includes('_chimap.nii')) return 'qsm';
    if (lower.includes('_t2starmap.nii')) return 't2star';
    if (lower.includes('_r2starmap.nii')) return 'r2star';
    if (lower.includes('_mip.nii')) return 'minip';
    if (lower.includes('_swi.nii')) return 'swi';
    if (lower.includes('_mask.nii')) return 'mask';
    return null;
  };
  const seenRoles = new Set();
  for (const file of files) {
    const role = classify(file);
    if (role && !seenRoles.has(role)) {
      seenRoles.add(role);
      artifacts.push({ role, path: resolve(file) });
    }
  }
  const report = {
    schemaVersion: 1,
    app: 'qsmbly',
    operation: 'reconstruct',
    artifacts,
  };
  await mkdir(dirname(resolve(reportPath)), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return report;
}

function stripWrapperRunFlags(args) {
  let classicalOnly = process.env.QSMBLY_CLASSICAL_ONLY === '1';
  let reportPath = null;
  let configPath = null;
  const forwarded = [];
  const positionals = [];
  let afterSep = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!afterSep && arg === '--') {
      afterSep = true;
      forwarded.push(arg);
      continue;
    }
    if (!afterSep && arg === '--classical-only') {
      classicalOnly = true;
      continue;
    }
    if (!afterSep && arg === '--report') {
      reportPath = args[i + 1] ?? null;
      if (!reportPath) throw new Error('--report requires a file path.');
      i += 1;
      continue;
    }
    if (!afterSep && arg.startsWith('--report=')) {
      reportPath = arg.slice('--report='.length);
      if (!reportPath) throw new Error('--report requires a file path.');
      continue;
    }
    if (!afterSep && (arg === '--config' || arg === '-c')) {
      configPath = args[i + 1] ?? null;
    } else if (!afterSep && arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    }
    forwarded.push(arg);
    if (i > 0 && (afterSep || !arg.startsWith('-'))) {
      positionals.push(arg);
    }
  }
  return { classicalOnly, reportPath, configPath, forwarded, positionals };
}

/** Run the pinned QSMxT after preparing its verified local weights; resolves to its exit code. */
export async function runQsmxt(args, { onProgress = () => {}, offline = offlineByDefault() } = {}) {
  if (args[0] === 'update') {
    throw new Error(`qsmbly pins QSMxT ${QSMXT.version}. Install a newer QSMbly release instead of "update".`);
  }
  const { classicalOnly, reportPath, configPath, forwarded, positionals } = stripWrapperRunFlags(args);
  const separator = forwarded.indexOf('--');
  const options = separator < 0 ? forwarded : forwarded.slice(0, separator);
  const help = forwarded[0] === 'help' || options.some((arg) => ['--help', '-h'].includes(arg));
  const exampleList = forwarded[0] === 'example' && options.includes('--list');
  if (!help && ['slurm', 'tui'].includes(forwarded[0])) {
    throw new Error('QSMbly does not support native SLURM generation or the TUI: their jobs launch QSMxT directly and bypass verified model preflight. Use "run" for processing and write scheduler jobs that invoke "qsmbly run".');
  }
  if (offline && !help && forwarded[0] === 'example' && !exampleList) {
    throw new Error('Offline QSMbly does not support example downloads. Use "example --list", or prepare example data online and process it with "run" offline.');
  }
  const compute = !CONTROL_COMMANDS.has(forwarded[0]) && !help && !(forwarded[0] === 'run' && options.includes('--dry'));
  let modelDir = defaultCacheDir();
  let emptyClassicalDir = null;
  let extraEnv = {};
  if (compute && classicalOnly) {
    const configText = configPath ? await readFile(configPath, 'utf8') : '';
    validateClassicalOnlyArgs(forwarded, configText);
    emptyClassicalDir = join(tmpdir(), `qsmbly-classical-empty-${randomUUID()}`);
    await mkdir(emptyClassicalDir, { recursive: true });
    modelDir = emptyClassicalDir;
    extraEnv = {
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '',
    };
  } else if (compute) {
    modelDir = await ensureNativeModelDirectory(nativeModelAssets(), { offline, onProgress });
  }
  const child = spawn(qsmxtExecutable(), forwarded, {
    stdio: 'inherit',
    env: { ...qsmxtEnvironment({ modelDir }), ...extraEnv },
  });
  // The terminal delivers Ctrl-C to QSMxT as well; wait for it to stop rather than leaving it running.
  const ignore = () => {};
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, ignore);
  try {
    const exitCode = await new Promise((resolvePromise, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolvePromise(code ?? 128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 }[signal] ?? 1)));
    });
    if (exitCode === 0 && reportPath && forwarded[0] === 'run' && positionals.length >= 2) {
      await writeQsmblyReport(positionals[1], reportPath);
    }
    return exitCode;
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(signal, ignore);
    if (emptyClassicalDir) await rm(emptyClassicalDir, { recursive: true, force: true });
  }
}
