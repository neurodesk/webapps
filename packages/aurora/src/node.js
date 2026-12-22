// Node.js execution and verified ONNX model cache driver for @neurodesk/aurora.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { claimOutputDir } from '@neurodesk/node-drivers/output-dir';
import { readNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';
import packageJson from '../package.json' with { type: 'json' };
import { DEFAULT_MODEL_ID, MODELS, manifest, modelById } from './models.js';
import { DEFAULT_THRESHOLD, segmentMetastasis } from './pipeline.js';
import { segmentationResults, stemName } from './results.js';

process.env.ORT_DISABLE_TELEMETRY = '1';
const ort = await import('onnxruntime-node');

export { DEFAULT_MODEL_ID, MODELS, manifest, modelById };

const IDENTITY_MODEL = Buffer.from('CAc6NwoQCgF4EgF5IghJZGVudGl0eRIBZ1oPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAFCAhAN', 'base64');

const offlineDefault = () => process.env.NEURODESK_OFFLINE === '1';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function installedDigest(assets) {
  const entries = assets.map(({ filename, sha256: digest }) => [filename, digest]).sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256(JSON.stringify(Object.fromEntries(entries)));
}

export function defaultCacheDir() {
  const envDir = process.env.NEURODESK_AURORA_MODEL_DIR;
  if (envDir !== undefined && envDir.trim()) return envDir.trim();
  return join(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'neurodesk',
    'aurora',
    installedDigest(MODELS).slice(0, 16),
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
    throw new Error(`${asset.filename} is missing from offline model directory ${dir}. Run "aurora download-models" while online.`);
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

export async function downloadModels({ cacheDir = defaultCacheDir(), onProgress = () => {}, signal } = {}) {
  const paths = [];
  for (const asset of MODELS) {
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
  const bundled = [];
  for (const asset of MODELS) {
    let ok = false;
    try {
      ok = await verifiedFile(join(dir, asset.filename), asset);
    } catch {
      ok = false;
    }
    bundled.push({ id: asset.id, filename: asset.filename, present: ok });
  }
  return {
    app: 'aurora',
    version: packageJson.version,
    executable: process.execPath,
    node: process.version,
    onnxRuntime: ort.env.versions.node,
    platform: process.platform,
    arch: process.arch,
    threads: intraOpNumThreads,
    cacheDir: dir,
    models: bundled,
  };
}

export async function runAurora({
  t1c,
  outputDir,
  threshold = DEFAULT_THRESHOLD,
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineDefault(),
  reportPath = null,
  onProgress = () => {},
  signal,
}) {
  if (!t1c) throw new Error('A skull-stripped 1 mm BraTS/SRI24 T1c NIfTI image is required.');
  if (!outputDir) throw new Error('An output directory is required.');
  const destDir = resolve(outputDir);
  const outputClaim = await claimOutputDir(destDir, { overwrite: true, tool: 'aurora' });

  try {
    const rawBytes = await readFile(resolve(t1c));
    const niftiBytes = rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b
      ? gunzipSync(rawBytes)
      : rawBytes;
    const vol = readNiftiVolume(
      new Uint8Array(niftiBytes.buffer, niftiBytes.byteOffset, niftiBytes.byteLength),
      basename(t1c),
    );
    const model = modelById(DEFAULT_MODEL_ID);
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
      seg = await segmentMetastasis({
        volume: { dims: vol.dims, affine: vol.affine, data: vol.data },
        model,
        threshold,
        signal,
        runPatch: async (patchData) => {
          const tensor = new ort.Tensor('float32', patchData, [1, 1, ...model.patch]);
          const outputs = await session.run({ [inputName]: tensor });
          const out = outputs[outputName];
          const copy = new Float32Array(out.data);
          tensor.dispose();
          out.dispose();
          return copy;
        },
        onPatch: (done, total) => onProgress(`Patch ${done}/${total}`),
      });
    } finally {
      await session.release();
    }

    const caseLabel = stemName(basename(t1c));
    const results = segmentationResults(
      {
        labels: seg.labels,
        wholeMask: seg.wholeMask,
        enhancingMask: seg.enhancingMask,
        dims: seg.dims,
        affine: seg.affine,
        headerBytes: vol.version === 1 && niftiBytes.byteLength >= 352 ? niftiBytes.slice(0, 352).buffer : null,
      },
      caseLabel,
    );

    const elapsedSeconds = Number(((performance.now() - started) / 1000).toFixed(2));
    const summary = {
      model: model.id,
      threshold,
      lesion_count: results.lesions.length,
      whole_lesion_ml: Number((results.rows.find((r) => r.id === 'WL')?.ml ?? 0).toFixed(3)),
      metastasis_ml: Number((results.rows.find((r) => r.id === 'MET')?.ml ?? 0).toFixed(3)),
      elapsed_seconds: elapsedSeconds,
    };

    const segName = `${results.segmentation.name}.gz`;
    const wholeName = `${results.wholeMask.name}.gz`;
    const metName = `${results.enhancingMask.name}.gz`;
    const tableName = results.table.name;
    const qcName = 'qc-report.json';

    await outputClaim.publish([
      { name: segName, data: gzipSync(results.segmentation.bytes) },
      { name: wholeName, data: gzipSync(results.wholeMask.bytes) },
      { name: metName, data: gzipSync(results.enhancingMask.bytes) },
      { name: tableName, data: Buffer.from(results.table.text, 'utf8') },
      { name: qcName, data: Buffer.from(`${JSON.stringify(summary, null, 2)}\n`, 'utf8') },
    ]);

    const segPath = join(destDir, segName);
    const wholePath = join(destDir, wholeName);
    const metPath = join(destDir, metName);
    const tablePath = join(destDir, tableName);
    const qcPath = join(destDir, qcName);

    if (reportPath) {
      const resolvedReport = resolve(reportPath);
      await mkdir(dirname(resolvedReport), { recursive: true });
      const report = {
        schemaVersion: 1,
        app: 'aurora',
        operation: 'segment',
        parameters: { threshold, threads: numThreads },
        summary,
        artifacts: [
          { role: 'segmentation', path: segPath, mediaType: 'application/gzip' },
          { role: 'whole_mask', path: wholePath, mediaType: 'application/gzip' },
          { role: 'metastasis_mask', path: metPath, mediaType: 'application/gzip' },
          { role: 'volumes', path: tablePath, mediaType: 'text/tab-separated-values' },
          { role: 'qc-report', path: qcPath, mediaType: 'application/json' },
        ],
      };
      await writeFile(resolvedReport, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    return { outputDir: destDir, files: [segPath, wholePath, metPath, tablePath, qcPath], summary };
  } finally {
    await outputClaim.release();
  }
}
