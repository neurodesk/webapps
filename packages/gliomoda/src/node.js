// Node.js execution and verified ONNX model cache driver for @neurodesk/gliomoda.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { claimOutputDir } from '@neurodesk/node-drivers/output-dir';
import { readVolume } from '@neurodesk/synthsr';
import packageJson from '../package.json' with { type: 'json' };
import { MODELS, manifest, modelById } from './models.js';
import { MODALITIES, modeFor, segmentGlioma } from './pipeline.js';
import { caseName, segmentationResults } from './results.js';

process.env.ORT_DISABLE_TELEMETRY = '1';
const ort = await import('onnxruntime-node');

export { MODELS, manifest, modelById };

const IDENTITY_MODEL = Buffer.from('CAc6NwoQCgF4EgF5IghJZGVudGl0eRIBZ1oPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAFCAhAN', 'base64');

// Default offline portable bundle covers every T1c-containing PlainConvUNet combination
// (t1c alone, 2-seq pairs, 3-seq t1c+t1n+t2w, and full 4-seq BraTS).
export const BUNDLED_MODEL_IDS = Object.freeze([
  't1c',
  't1c-t2f',
  't1c-t1n',
  't1c-t2w',
  't1c-t1n-t2w',
  't1c-t2f-t1n-t2w',
]);
export const BUNDLED_MODELS = Object.freeze(BUNDLED_MODEL_IDS.map((id) => modelById(id)));

const offlineDefault = () => process.env.NEURODESK_OFFLINE === '1';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function installedDigest(assets) {
  const entries = assets.map(({ filename, sha256: digest }) => [filename, digest]).sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256(JSON.stringify(Object.fromEntries(entries)));
}

export function defaultCacheDir() {
  const envDir = process.env.NEURODESK_GLIOMODA_MODEL_DIR;
  if (envDir !== undefined && envDir.trim()) return envDir.trim();
  return join(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'neurodesk',
    'gliomoda',
    installedDigest(BUNDLED_MODELS).slice(0, 16),
  );
}

async function verifiedFile(filePath, asset) {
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

async function ensureAsset(asset, { cacheDir, offline, onProgress = () => {}, signal }) {
  signal?.throwIfAborted();
  const dir = resolve(cacheDir);
  const dest = join(dir, asset.filename);
  if (await verifiedFile(dest, asset)) return dest;
  if (offline) {
    throw new Error(`${asset.filename} is missing from offline model directory ${dir}. Run "gliomoda download-models" while online.`);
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
    await verifiedFile(tmp, asset);
    await rename(tmp, dest);
    return dest;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export function selectModelForRoles(roles, { resEncL = false } = {}) {
  const ordered = MODALITIES.filter((m) => roles.includes(m));
  if (!ordered.length) throw new Error('At least one of --t1c, --t2f, --t1n, or --t2w is required.');
  const mode = modeFor(ordered);
  if (resEncL) {
    if (ordered.length !== 4) throw new Error('--res-enc-l requires all four sequences (t1c, t2f, t1n, t2w).');
    return modelById('t1c-t2f-t1n-t2w_ResEncL');
  }
  const exact = MODELS.find((m) => m.id === mode);
  if (exact) return exact;
  // GlioMODA ships 11 PlainConvUNet combinations; if an unshipped 3-seq subset (e.g. t1c+t2f+t1n)
  // is supplied, pick the largest matching subset model cleanly.
  const candidates = MODELS
    .filter((m) => !m.id.endsWith('_ResEncL') && m.channels.every((c) => ordered.includes(c)))
    .sort((a, b) => b.channels.length - a.channels.length);
  if (candidates.length) return candidates[0];
  throw new Error(`GlioMODA has no model for sequence combination: ${mode}.`);
}

export async function downloadModels({ cacheDir = defaultCacheDir(), all = false, onProgress = () => {}, signal } = {}) {
  const list = all ? MODELS : BUNDLED_MODELS;
  const paths = [];
  for (const asset of list) {
    paths.push(await ensureAsset(asset, { cacheDir, offline: false, onProgress, signal }));
  }
  return { cacheDir: resolve(cacheDir), assets: paths };
}

export async function checkInstallation({ cacheDir = defaultCacheDir(), threads } = {}) {
  const intraOpNumThreads = threads || Math.max(1, availableParallelism());
  const session = await ort.InferenceSession.create(IDENTITY_MODEL, {
    executionProviders: ['cpu'],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });
  try {
    const input = new ort.Tensor('float32', Float32Array.of(42), [1]);
    const out = await session.run({ x: input });
    if (out.y.data[0] !== 42) throw new Error('ONNX Runtime identity self-check failed');
  } finally {
    await session.release();
  }
  const dir = resolve(cacheDir);
  const models = [];
  for (const asset of BUNDLED_MODELS) {
    let ok = false;
    try {
      ok = await verifiedFile(join(dir, asset.filename), asset);
    } catch {
      ok = false;
    }
    models.push({ id: asset.id, filename: asset.filename, present: ok });
  }
  return {
    app: 'gliomoda',
    version: packageJson.version,
    executable: process.execPath,
    node: process.version,
    onnxRuntime: ort.env.versions.node,
    platform: process.platform,
    arch: process.arch,
    threads: intraOpNumThreads,
    cacheDir: dir,
    models,
  };
}

async function loadNifti(filePath) {
  const raw = await readFile(resolve(filePath));
  const bytes = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
  return readVolume(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

export async function runGlioModa({
  inputs,
  outputDir,
  mirror = true,
  resEncL = false,
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineDefault(),
  reportPath = null,
  onProgress = () => {},
  signal,
}) {
  if (!outputDir) throw new Error('An output directory is required.');
  const supplied = Object.entries(inputs || {}).filter(([, p]) => Boolean(p));
  if (!supplied.length) throw new Error('At least one input sequence (t1c, t2f, t1n, or t2w) is required.');
  const destDir = resolve(outputDir);
  const outputClaim = await claimOutputDir(destDir, { overwrite: true, tool: 'gliomoda' });

  try {
    const roles = supplied.map(([role]) => role);
    const model = selectModelForRoles(roles, { resEncL });

    const volumes = {};
    for (const [role, filePath] of supplied) {
      if (!model.channels.includes(role)) continue;
      volumes[role] = await loadNifti(filePath);
    }

    const modelPath = await ensureAsset(model, { cacheDir, offline, onProgress, signal });
    const numThreads = threads || Math.max(1, availableParallelism());
    const started = performance.now();
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: numThreads,
      interOpNumThreads: 1,
    });

    let seg;
    try {
      const inputName = session.inputNames[0];
      const outputName = session.outputNames[0];
      seg = await segmentGlioma({
        volumes,
        model,
        mirror,
        signal,
        runPatch: async (patchData) => {
          const tensor = new ort.Tensor('float32', patchData, [1, model.channels.length, ...model.patch]);
          const outputs = await session.run({ [inputName]: tensor });
          const out = outputs[outputName];
          const copy = new Float32Array(out.data);
          tensor.dispose();
          out.dispose();
          return copy;
        },
        onPatch: (done, total) => onProgress(`Pass ${done}/${total}`),
      });
    } finally {
      await session.release();
    }

    const label = caseName(supplied.map(([, p]) => basename(p)));
    const results = segmentationResults(seg, label);

    const elapsedSeconds = Number(((performance.now() - started) / 1000).toFixed(2));
    const summary = {
      model: model.id,
      channels: model.channels,
      mirror,
      whole_tumour_ml: Number((results.rows.find((r) => r.id === 'WT')?.ml ?? 0).toFixed(3)),
      tumour_core_ml: Number((results.rows.find((r) => r.id === 'TC')?.ml ?? 0).toFixed(3)),
      enhancing_tumour_ml: Number((results.rows.find((r) => r.id === 'ET')?.ml ?? 0).toFixed(3)),
      elapsed_seconds: elapsedSeconds,
    };

    const segName = `${results.segmentation.name}.gz`;
    const tableName = results.table.name;
    const qcName = 'qc-report.json';
    await outputClaim.publish([
      { name: segName, data: gzipSync(results.segmentation.bytes) },
      { name: tableName, data: Buffer.from(results.table.text, 'utf8') },
      { name: qcName, data: Buffer.from(`${JSON.stringify(summary, null, 2)}\n`, 'utf8') },
    ]);

    const segPath = join(destDir, segName);
    const tablePath = join(destDir, tableName);
    const qcPath = join(destDir, qcName);

    if (reportPath) {
      const resolvedReport = resolve(reportPath);
      await mkdir(dirname(resolvedReport), { recursive: true });
      const report = {
        schemaVersion: 1,
        app: 'gliomoda',
        operation: 'segment',
        parameters: { mirror, resEncL, threads: numThreads },
        summary,
        artifacts: [
          { role: 'segmentation', path: segPath, mediaType: 'application/gzip' },
          { role: 'volumes', path: tablePath, mediaType: 'text/tab-separated-values' },
          { role: 'qc-report', path: qcPath, mediaType: 'application/json' },
        ],
      };
      await writeFile(resolvedReport, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    return { outputDir: destDir, files: [segPath, tablePath, qcPath], summary };
  } finally {
    await outputClaim.release();
  }
}
