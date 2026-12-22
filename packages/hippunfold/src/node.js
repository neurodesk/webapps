// Node.js execution and verified ONNX/template/atlas cache driver for @neurodesk/hippunfold.
// Runs the exact same runHippUnfold orchestrator and committed WASM kernels as the web app.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHmcRegistration } from '@neurodesk/hmc-registration';
import { createLayniiRunner } from '@neurodesk/laynii';
import { createN4 } from '@neurodesk/n4';
import { loadNodeNiftyReg } from '@neurodesk/niftyreg/node';
import { createNiftiFromData, decodeNiftiBuffer, readNiftiFrames } from '@neurodesk/webapp-components/file-io/nifti';
import manifest from '../model.manifest.json' with { type: 'json' };
import packageJson from '../package.json' with { type: 'json' };
import { createAnts2D } from './ants2d.js';
import {
  DEFAULT_FOLD_BY_MODEL,
  SUPPORTED_DENSITIES,
  SUPPORTED_MODELS,
  indexManifestAssets,
} from './assets.js';
import { runHippUnfold, upstreamN4BuildArguments } from './pipeline.js';

process.env.ORT_DISABLE_TELEMETRY = '1';
const ort = await import('onnxruntime-node');

export { manifest };

const IDENTITY_MODEL = Buffer.from('CAc6NwoQCgF4EgF5IghJZGVudGl0eRIBZ1oPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAFCAhAN', 'base64');
const MANIFEST_BY_KEY = indexManifestAssets(manifest);

// Default offline bundle includes every template/atlas asset plus the empirical best fold
// per contrast (t1w fold 2, t2w fold 3, synthseg fold 1) so all 3 models work offline cleanly.
export const BUNDLED_ASSETS = Object.freeze(
  (manifest.assets || []).filter((asset) => {
    if (!asset.model) return true;
    return asset.fold === DEFAULT_FOLD_BY_MODEL[asset.model];
  }),
);
export const ALL_ASSETS = Object.freeze(manifest.assets || []);

const offlineDefault = () => process.env.NEURODESK_OFFLINE === '1';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function installedDigest(assets) {
  const entries = assets.map(({ filename, sha256: digest }) => [filename, digest]).sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256(JSON.stringify(Object.fromEntries(entries)));
}

export function defaultCacheDir() {
  const envDir = process.env.NEURODESK_HIPPUNFOLD_MODEL_DIR;
  if (envDir !== undefined && envDir.trim()) {
    return envDir.trim();
  }
  return join(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'neurodesk',
    'hippunfold',
    installedDigest(BUNDLED_ASSETS).slice(0, 16),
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
    throw new Error(
      `${asset.filename} is missing from offline model directory ${dir}. Run "hippunfold download-models" while online.`,
    );
  }
  await mkdir(dirname(dest), { recursive: true });
  onProgress(`Downloading ${asset.filename} (${(asset.bytes / 1e6).toFixed(1)} MB)`);
  const response = await fetch(asset.url, { signal });
  if (!response.ok || !response.body) {
    throw new Error(`Download ${asset.filename}: HTTP ${response.status}`);
  }
  const tmp = join(dirname(dest), `.${basename(dest)}.${randomUUID()}.part`);
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(tmp));
    await verifiedFile(tmp, asset);
    await rename(tmp, dest);
    return dest;
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export async function loadNodeAnts2D({ onLog } = {}) {
  const wasmUrl = new URL('../ants2d/wasm/ants2d.wasm', import.meta.url);
  const modUrl = new URL('../ants2d/wasm/ants2d.mjs', import.meta.url);
  const [wasmBinary, { default: createModule }] = await Promise.all([
    readFile(wasmUrl),
    import(modUrl),
  ]);
  return createAnts2D({ createModule, wasmBinary, onLog });
}

let cachedHippWasm = null;
async function loadNodeHippWasm() {
  if (!cachedHippWasm) {
    const mod = await import('../wasm/hippunfold_wasm.js');
    const wasmBytes = await readFile(new URL('../wasm/hippunfold_wasm_bg.wasm', import.meta.url));
    mod.initSync({ module: wasmBytes });
    cachedHippWasm = mod;
  }
  return cachedHippWasm;
}

async function loadNodeKernels({ threads, onLog = () => {} }) {
  const n4WasmUrl = fileURLToPath(import.meta.resolve('@neurodesk/n4/wasm'));
  const hmcWasmUrl = fileURLToPath(import.meta.resolve('@neurodesk/hmc-registration/wasm'));
  const lnWasmUrl = fileURLToPath(import.meta.resolve('@neurodesk/laynii/wasm'));
  const [
    n4Bin, hmcBin, lnBin,
    { default: createN4Mod },
    { default: createHmcMod },
    { default: createLnMod },
    niftyreg,
    ants2d,
    wasm,
  ] = await Promise.all([
    readFile(n4WasmUrl),
    readFile(hmcWasmUrl),
    readFile(lnWasmUrl),
    import('@neurodesk/n4/module'),
    import('@neurodesk/hmc-registration/module'),
    import('@neurodesk/laynii/module'),
    loadNodeNiftyReg({ onLog }),
    loadNodeAnts2D({ onLog }),
    loadNodeHippWasm(),
  ]);
  const [n4, ants3d, laynii] = await Promise.all([
    createN4({
      createModule: createN4Mod,
      wasmBinary: new Uint8Array(n4Bin),
      buildArguments: upstreamN4BuildArguments,
      onLog,
    }),
    createHmcRegistration({
      createModule: createHmcMod,
      wasmBinary: new Uint8Array(hmcBin),
      onLog,
    }),
    createLayniiRunner({
      createModule: createLnMod,
      wasmBinary: new Uint8Array(lnBin),
      onLog,
    }),
  ]);
  const ortAdapter = {
    Tensor: ort.Tensor,
    InferenceSession: {
      create: (modelBytes, opts = {}) => ort.InferenceSession.create(modelBytes, {
        ...opts,
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
        intraOpNumThreads: threads,
        interOpNumThreads: 1,
      }),
    },
  };
  return { n4, niftyreg, ants3d, ants2d, laynii, wasm, ort: ortAdapter };
}

export async function downloadModels({
  cacheDir = defaultCacheDir(),
  offline = offlineDefault(),
  allFolds = false,
  onProgress = () => {},
  signal,
} = {}) {
  const list = allFolds ? ALL_ASSETS : BUNDLED_ASSETS;
  const files = [];
  for (const asset of list) {
    const filePath = await ensureAsset(asset, { cacheDir, offline, onProgress, signal });
    files.push({ key: asset.key, filename: asset.filename, path: filePath, bytes: asset.bytes, sha256: asset.sha256 });
  }
  return {
    ok: true,
    cacheDir: resolve(cacheDir),
    count: files.length,
    allFolds,
    models: files,
  };
}

export async function checkInstallation({ cacheDir } = {}) {
  const session = await ort.InferenceSession.create(IDENTITY_MODEL, {
    executionProviders: ['cpu'],
    intraOpNumThreads: 1,
  });
  const input = new ort.Tensor('float32', Float32Array.of(42), [1]);
  let result;
  try {
    result = await session.run({ x: input });
    if (result.y.data[0] !== 42) {
      throw new Error('ONNX Runtime CPU self-check failed.');
    }
  } finally {
    input.dispose();
    result?.y?.dispose();
    await session.release();
  }

  const wasm = await loadNodeHippWasm();
  if (!wasm || typeof wasm.decode_nifti_f32 !== 'function') {
    throw new Error('HippUnfold Rust/WASM self-check failed.');
  }

  const dirToVerify = cacheDir ?? process.env.NEURODESK_HIPPUNFOLD_MODEL_DIR;
  let modelsVerified = false;
  if (dirToVerify !== undefined && dirToVerify.trim()) {
    const resolvedDir = resolve(dirToVerify.trim());
    for (const asset of BUNDLED_ASSETS) {
      const present = await verifiedFile(join(resolvedDir, asset.filename), asset);
      if (!present) {
        throw new Error(`${asset.filename} is missing from model directory ${resolvedDir}`);
      }
    }
    modelsVerified = true;
  }

  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    version: packageJson.version,
    onnxRuntime: ort.env.versions.node,
    executionProvider: 'cpu',
    bundledAssets: BUNDLED_ASSETS.length,
    modelsVerified,
  };
}

async function combineSubfieldMasks(leftBytes, rightBytes) {
  if (leftBytes && !rightBytes) return leftBytes;
  if (rightBytes && !leftBytes) return rightBytes;
  const leftBuf = await decodeNiftiBuffer(new Uint8Array(leftBytes));
  const rightBuf = await decodeNiftiBuffer(new Uint8Array(rightBytes));
  const left = readNiftiFrames(leftBuf);
  const right = readNiftiFrames(rightBuf);
  const merged = new Uint8Array(left.data.length);
  for (let i = 0; i < merged.length; i += 1) {
    const lv = Math.round(left.data[i]);
    const rv = Math.round(right.data[i]);
    merged[i] = lv > 0 ? lv : rv;
  }
  return gzipSync(new Uint8Array(createNiftiFromData(merged, leftBuf, { dims: left.dims })));
}

export async function unfoldHippocampus({
  input,
  output,
  model = 't1w',
  templateContrast = null,
  hemispheres = 'both',
  density = '8k',
  folds = 1,
  runN4 = true,
  shapeInjection = true,
  unfoldReg = true,
  includeDentate = false,
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineDefault(),
  reportPath = null,
  onProgress = () => {},
  onLog = () => {},
  signal,
} = {}) {
  if (!input || !output) throw new Error('An input structural MRI and an output directory are required.');
  if (!SUPPORTED_MODELS.includes(model)) {
    throw new Error(`Invalid --model "${model}"; expected ${SUPPORTED_MODELS.join(', ')}.`);
  }
  if (!SUPPORTED_DENSITIES.includes(density)) {
    throw new Error(`Invalid --density "${density}"; expected ${SUPPORTED_DENSITIES.join(', ')}.`);
  }
  if (![1, 5].includes(folds)) {
    throw new Error(`Invalid --folds ${folds}; expected 1 or 5.`);
  }
  const hemiList = hemispheres === 'both' ? ['L', 'R'] : [hemispheres];
  if (!hemiList.every((h) => h === 'L' || h === 'R')) {
    throw new Error(`Invalid --hemispheres "${hemispheres}"; expected both, L, or R.`);
  }

  const intraOpNumThreads = threads ?? Math.max(1, Math.min(8, availableParallelism()));
  const imageBytes = new Uint8Array(await readFile(input));
  const subjectId = basename(input).replace(/\.nii(\.gz)?$/i, '').replace(/[^A-Za-z0-9._-]+/g, '_') || 'sub-01';
  const kernels = await loadNodeKernels({ threads: intraOpNumThreads, onLog });
  const assetCache = new Map();

  const assets = {
    async loadAsset(key, opts = {}) {
      if (assetCache.has(key)) return assetCache.get(key);
      const entry = MANIFEST_BY_KEY[key];
      if (!entry) throw new Error(`Unknown HippUnfold asset key: ${key}`);
      const filePath = await ensureAsset(entry, { cacheDir, offline, onProgress, signal: opts.signal ?? signal });
      const raw = new Uint8Array(await readFile(filePath));
      if (!entry.model) assetCache.set(key, raw);
      return raw;
    },
    async loadText(key, opts = {}) {
      const bytes = await this.loadAsset(key, opts);
      const plain = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
        ? gunzipSync(bytes)
        : bytes;
      return new TextDecoder().decode(plain);
    },
  };

  const res = await runHippUnfold({
    imageBytes,
    subjectId,
    model,
    templateContrast,
    hemispheres: hemiList,
    density,
    runN4,
    shapeInjection,
    unfoldReg,
    includeDentate,
    ensemble: folds === 5,
    executionProviders: ['cpu'],
    kernels,
    assets,
    signal,
    onProgress: ({ message }) => onProgress(message),
    onLog,
  });

  const outDir = resolve(output);
  await mkdir(outDir, { recursive: true });
  const artifacts = [];
  const save = async (role, filename, bytes, mediaType) => {
    const dest = join(outDir, filename);
    await writeFile(dest, bytes);
    artifacts.push({ role, path: dest, mediaType });
  };

  const leftSf = res.hemispheres.L?.subfieldsOrig ?? null;
  const rightSf = res.hemispheres.R?.subfieldsOrig ?? null;
  const combinedSf = await combineSubfieldMasks(leftSf, rightSf);
  await save('subfields', `${subjectId}_desc-subfields_dseg.nii.gz`, combinedSf, 'application/gzip');

  for (const hemi of hemiList) {
    const h = res.hemispheres[hemi];
    if (!h) continue;
    await save(`subfields_${hemi}`, `${subjectId}_hemi-${hemi}_space-orig_desc-subfields_dseg.nii.gz`, h.subfieldsOrig, 'application/gzip');
    await save(`subfields_crop_${hemi}`, `${subjectId}_hemi-${hemi}_space-crop_desc-subfields_dseg.nii.gz`, h.subfieldsCrop, 'application/gzip');
    await save('surfaces', `${subjectId}_hemi-${hemi}_den-${density}_midthickness.surf.gii`, h.surfaces.midthicknessOrig, 'application/x-gifti');
    await save('surfaces', `${subjectId}_hemi-${hemi}_den-${density}_inner.surf.gii`, h.surfaces.innerOrig, 'application/x-gifti');
    await save('surfaces', `${subjectId}_hemi-${hemi}_den-${density}_outer.surf.gii`, h.surfaces.outerOrig, 'application/x-gifti');
    await save('surfaces', `${subjectId}_hemi-${hemi}_space-unfold_den-${density}_midthickness.surf.gii`, h.surfaces.unfold, 'application/x-gifti');
    await save('metrics', `${subjectId}_hemi-${hemi}_den-${density}_thickness.shape.gii`, h.metrics.thickness, 'application/x-gifti');
    await save('metrics', `${subjectId}_hemi-${hemi}_den-${density}_curvature.shape.gii`, h.metrics.curvature, 'application/x-gifti');
    await save('metrics', `${subjectId}_hemi-${hemi}_den-${density}_gyrification.shape.gii`, h.metrics.gyrification, 'application/x-gifti');
    await save('metrics', `${subjectId}_hemi-${hemi}_den-${density}_subfields.label.gii`, h.metrics.subfieldsLabel, 'application/x-gifti');
  }

  await save('volumes', `${subjectId}_desc-subfields_volumes.tsv`, res.volumesTsv, 'text/tab-separated-values');
  await save('qc', `${subjectId}_desc-hippunfold_qc.json`, res.qcJson, 'application/json');

  const reportObj = {
    schemaVersion: 1,
    app: 'hippunfold',
    operation: 'unfold',
    parameters: {
      model,
      templateContrast: res.qc.template_contrast,
      hemispheres,
      density,
      folds,
      runN4,
      shapeInjection,
      unfoldReg,
      includeDentate,
      threads: intraOpNumThreads,
    },
    summary: {
      pipeline_version: res.qc.pipeline_version,
      hemispheres: Object.keys(res.qc.hemispheres),
      partial: res.qc.partial,
      warnings: res.qc.warnings.length,
      elapsed_s: Number((res.qc.elapsed_ms / 1000).toFixed(1)),
    },
    artifacts,
  };

  if (reportPath) {
    const resolvedReport = resolve(reportPath);
    await mkdir(dirname(resolvedReport), { recursive: true });
    await writeFile(resolvedReport, `${JSON.stringify(reportObj, null, 2)}\n`, 'utf8');
  }

  return reportObj;
}
