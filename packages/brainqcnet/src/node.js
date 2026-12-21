// Node.js execution and verified ONNX model cache driver for @neurodesk/brainqcnet.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzipSync } from 'node:zlib';
import { decodeNiftiBuffer } from '@neurodesk/webapp-components/file-io/nifti';
import { IMG_SIZE } from './slices.js';
import {
  DEFAULT_AREAS,
  DEFAULT_METHOD,
  INPUT_NAME,
  MODEL,
  OUTPUT_NAME,
  flaggedSliceMap,
  localCsv,
  manifest,
  runBrainQCNet,
  subjectId,
  tableCsv,
  totCsv,
  volumeFromNifti,
} from './pipeline.js';

process.env.ORT_DISABLE_TELEMETRY = '1';
const ort = await import('onnxruntime-node');

export { MODEL, manifest };

const offlineDefault = () => process.env.NEURODESK_OFFLINE === '1';

export function defaultCacheDir() {
  const envDir = process.env.NEURODESK_BRAINQCNET_MODEL_DIR;
  if (envDir !== undefined && envDir.trim()) {
    return envDir.trim();
  }
  return join(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'neurodesk',
    'brainqcnet',
    MODEL.sha256.slice(0, 16),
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

export async function ensureModel({ cacheDir = defaultCacheDir(), offline = offlineDefault(), onProgress = () => {}, signal } = {}) {
  signal?.throwIfAborted();
  const dir = resolve(cacheDir);
  const dest = join(dir, MODEL.filename);
  if (await verifiedFile(dest, MODEL)) return dest;
  if (offline) {
    throw new Error(
      `${MODEL.filename} is missing from offline model directory ${dir}. Run "brainqcnet download-models" while online.`,
    );
  }
  await mkdir(dir, { recursive: true });
  onProgress(`Downloading ${MODEL.filename} (${(MODEL.bytes / 1e6).toFixed(1)} MB)`);
  const response = await fetch(MODEL.url, { signal });
  if (!response.ok || !response.body) {
    throw new Error(`Download ${MODEL.filename}: HTTP ${response.status}`);
  }
  const tmp = join(dir, `.${MODEL.filename}.${randomUUID()}.part`);
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(tmp));
    await verifiedFile(tmp, MODEL);
    await rename(tmp, dest);
    return dest;
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export async function downloadModels({ cacheDir = defaultCacheDir(), offline = offlineDefault(), onProgress = () => {}, signal } = {}) {
  const modelPath = await ensureModel({ cacheDir, offline, onProgress, signal });
  return {
    ok: true,
    cacheDir: resolve(cacheDir),
    models: [{ filename: MODEL.filename, path: modelPath, bytes: MODEL.bytes, sha256: MODEL.sha256 }],
  };
}

export async function checkInstallation({ cacheDir = defaultCacheDir() } = {}) {
  const dir = resolve(cacheDir);
  const dest = join(dir, MODEL.filename);
  const modelPresent = await verifiedFile(dest, MODEL);
  if (offlineDefault() && !modelPresent) {
    throw new Error(`Offline BrainQCNet installation is missing verified model ${dest}.`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    cacheDir: dir,
    modelPresent,
    onnxRuntime: Boolean(ort.InferenceSession),
  };
}

function writeNifti3dUint8Gz(values, dims, rawHeaderBuffer, description = 'BrainQCNet flagged slices (0-3)') {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  if (values.length !== n) {
    throw new Error(`Expected ${n} voxels, got ${values.length}.`);
  }
  const srcView = new DataView(rawHeaderBuffer);
  const little = srcView.getInt32(0, true) === 348;
  const buf = Buffer.alloc(352 + n);
  if (little) {
    Buffer.from(rawHeaderBuffer, 0, 348).copy(buf, 0, 0, 348);
  } else {
    buf.writeInt32LE(348, 0);
    for (let i = 0; i < 8; i += 1) buf.writeInt16LE(srcView.getInt16(40 + i * 2, false), 40 + i * 2);
    for (let i = 0; i < 8; i += 1) buf.writeFloatLE(srcView.getFloat32(76 + i * 4, false), 76 + i * 4);
    buf.writeUInt8(new Uint8Array(rawHeaderBuffer)[123], 123);
    buf.writeInt16LE(srcView.getInt16(252, false), 252);
    buf.writeInt16LE(srcView.getInt16(254, false), 254);
    for (let i = 0; i < 18; i += 1) buf.writeFloatLE(srcView.getFloat32(256 + i * 4, false), 256 + i * 4);
  }
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(1, 48);
  buf.writeInt16LE(1, 50);
  buf.writeInt16LE(1, 52);
  buf.writeInt16LE(1, 54);
  buf.writeInt16LE(2, 70); // UINT8
  buf.writeInt16LE(8, 72);
  buf.writeFloatLE(0, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeFloatLE(0, 116);
  buf.fill(0, 148, 228);
  buf.write(String(description).slice(0, 79), 148, 'ascii');
  buf.write('n+1\0', 344, 'latin1');
  buf.set(values, 352);
  return gzipSync(buf);
}

export async function analyzeBrainQCNet({
  input,
  output,
  method = DEFAULT_METHOD,
  areas = DEFAULT_AREAS,
  batchSize = 8,
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineDefault(),
  reportPath,
  onProgress = () => {},
  signal,
}) {
  const t0 = Date.now();
  const modelPath = await ensureModel({ cacheDir, offline, onProgress, signal });
  const rawNifti = await decodeNiftiBuffer(await readFile(input));
  const volume = volumeFromNifti(rawNifti);

  const intra = threads ?? Math.max(1, Math.min(8, availableParallelism()));
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    intraOpNumThreads: intra,
    interOpNumThreads: 1,
    graphOptimizationLevel: 'all',
  });

  let result;
  try {
    result = await runBrainQCNet(volume, {
      method,
      areas,
      batchSize,
      signal,
      onProgress: (done, total) => onProgress(`Classified ${done}/${total} slices`),
      classify: async (batchInput, count) => {
        const tensor = new ort.Tensor('float32', batchInput, [count, 3, IMG_SIZE, IMG_SIZE]);
        const outputs = await session.run({ [INPUT_NAME]: tensor });
        const out = outputs[OUTPUT_NAME];
        return out.data instanceof Float32Array ? out.data : Float32Array.from(out.data);
      },
    });
  } finally {
    await session.release();
  }

  const seconds = (Date.now() - t0) / 1000;
  const outDir = resolve(output);
  await mkdir(outDir, { recursive: true });
  const name = basename(input);
  const stem = name.replace(/\.nii(\.gz)?$/i, '');
  const sub = subjectId(name);

  const mapData = flaggedSliceMap(volume.dims, result.crop, result.predictions);
  const mapPath = join(outDir, `${stem}_map.nii.gz`);
  const tablePath = join(outDir, `${stem}_table.csv`);
  const summaryPath = join(outDir, `${stem}_summary.csv`);
  const xAreasPath = join(outDir, `${stem}_xAreas.csv`);
  const yAreasPath = join(outDir, `${stem}_yAreas.csv`);
  const zAreasPath = join(outDir, `${stem}_zAreas.csv`);

  await Promise.all([
    writeFile(mapPath, writeNifti3dUint8Gz(mapData, volume.dims, rawNifti)),
    writeFile(tablePath, tableCsv(result.summary), 'utf8'),
    writeFile(summaryPath, totCsv(result.summary, sub, seconds), 'utf8'),
    writeFile(xAreasPath, localCsv(result.summary, 'x'), 'utf8'),
    writeFile(yAreasPath, localCsv(result.summary, 'y'), 'utf8'),
    writeFile(zAreasPath, localCsv(result.summary, 'z'), 'utf8'),
  ]);

  const { summary } = result;
  const reportObj = {
    schemaVersion: 1,
    app: 'brainqcnet',
    operation: 'check-quality',
    parameters: { method, areas },
    summary: {
      verdict: summary.pred === 1 ? 'artifact' : 'clean',
      artifact_probability: summary.proba,
      flagged_slices: summary.flagged.length,
      total_slices: summary.table.length,
      x_proba: summary.axes.x.proba,
      y_proba: summary.axes.y.proba,
      z_proba: summary.axes.z.proba,
      elapsed_s: Number(seconds.toFixed(2)),
    },
    artifacts: [
      { role: 'map', path: mapPath, mediaType: 'application/gzip' },
      { role: 'table', path: tablePath, mediaType: 'text/csv' },
      { role: 'summary', path: summaryPath, mediaType: 'text/csv' },
      { role: 'xAreas', path: xAreasPath, mediaType: 'text/csv' },
      { role: 'yAreas', path: yAreasPath, mediaType: 'text/csv' },
      { role: 'zAreas', path: zAreasPath, mediaType: 'text/csv' },
    ],
  };

  if (reportPath) {
    const resolvedReport = resolve(reportPath);
    await mkdir(dirname(resolvedReport), { recursive: true });
    await writeFile(resolvedReport, `${JSON.stringify(reportObj, null, 2)}\n`, 'utf8');
  }

  return reportObj;
}
