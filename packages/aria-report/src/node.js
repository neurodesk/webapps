// Node.js execution and verified ONNX model cache driver for @neurodesk/aria-report.
// Shares the exact ARIA-E, SHIVA-CMB, superficial siderosis, Greedy registration,
// MNI152 localization and FDA/Barkhof grading code with the web application.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { registerAffineGreedy, registerRigidGreedy, resliceAffineGreedy } from '@neurodesk/greedy';
import { loadGreedySingleThread } from '@neurodesk/greedy/single';
import { readVolume, writeVolume } from '@neurodesk/synthsr';
import { runSynthstrip } from '@neurodesk/synthstrip';
import { invertAffine4, multiplyAffine4, resampleFromTo, validateVolume, voxelSpacingMm } from '@neurodesk/tumour-report/preprocess';
import { readNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';
import { runFolds, toNetworkResolution } from '@neurodesk/white-matter-lesions';
import packageJson from '../package.json' with { type: 'json' };
import { FLAMES_FOLDS, SHIVA_CMB_FOLDS, SYNTHSTRIP, manifest, mniAtlasAssets } from './assets.js';
import {
  annotateFindingLocations,
  buildAriaReport,
  checkAriaProtocolWarnings,
  computeSlicePlaneAngleDeg,
  detectLongitudinalAriaE,
  detectSiderosisCandidates,
  extractMicrobleedFindings,
  extractSingleTimepointFlairFindings,
  invertGreedyMatrix,
  matchLongitudinalMicrobleeds,
  parseGreedyMatrix,
  pseudonymousCaseId,
  segmentMicrobleeds,
} from './index.js';

process.env.ORT_DISABLE_TELEMETRY = '1';
const ort = await import('onnxruntime-node');

export { manifest, SHIVA_CMB_FOLDS, SYNTHSTRIP, FLAMES_FOLDS };

const MAX_DECOMPRESSED_NIFTI_BYTES = 512 * 1024 * 1024;
const IDENTITY_MODEL = Buffer.from('CAc6NwoQCgF4EgF5IghJZGVudGl0eRIBZ1oPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAFCAhAN', 'base64');

const MNI_ASSETS = mniAtlasAssets();
export const MODEL_ASSETS = Object.freeze([
  SYNTHSTRIP,
  ...SHIVA_CMB_FOLDS,
  FLAMES_FOLDS[0],
  MNI_ASSETS.template,
  MNI_ASSETS.lateralisation,
  MNI_ASSETS.lobes,
]);

const offlineDefault = () => process.env.NEURODESK_OFFLINE === '1';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function installedDigest(assets) {
  const entries = assets.map(({ filename, sha256: digest }) => [filename, digest]).sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256(JSON.stringify(Object.fromEntries(entries)));
}

export function defaultCacheDir() {
  const envDir = process.env.NEURODESK_ARIA_REPORT_MODEL_DIR;
  if (envDir !== undefined && envDir.trim()) {
    return envDir.trim();
  }
  return join(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'neurodesk',
    'aria-report',
    installedDigest(MODEL_ASSETS).slice(0, 16),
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
      `${asset.filename} is missing from offline model directory ${dir}. Run "aria-report download-models" while online.`,
    );
  }
  if (!asset.url) {
    throw new Error(`${asset.filename} has no download URL configured.`);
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
    await rm(tmp, { force: true });
    throw error;
  }
}

export async function downloadModels({
  cacheDir = defaultCacheDir(),
  offline = offlineDefault(),
  onProgress = () => {},
  signal,
} = {}) {
  const files = [];
  for (const asset of MODEL_ASSETS) {
    const filePath = await ensureAsset(asset, { cacheDir, offline, onProgress, signal });
    files.push({ filename: asset.filename, path: filePath, bytes: asset.bytes, sha256: asset.sha256 });
  }
  return {
    ok: true,
    cacheDir: resolve(cacheDir),
    count: files.length,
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

  const greedy = await loadGreedySingleThread();
  if (!greedy || typeof greedy !== 'object') {
    throw new Error('Greedy single-thread WASM self-check failed.');
  }

  const dirToVerify = cacheDir ?? process.env.NEURODESK_ARIA_REPORT_MODEL_DIR;
  let modelsVerified = false;
  if (dirToVerify !== undefined && dirToVerify.trim()) {
    const resolvedDir = resolve(dirToVerify.trim());
    for (const asset of MODEL_ASSETS) {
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
    greedy: 'wasm-single',
    assets: MODEL_ASSETS.length,
    modelsVerified,
  };
}

const boundedGunzip = (bytes) => gunzipSync(bytes, { maxOutputLength: MAX_DECOMPRESSED_NIFTI_BYTES });

async function readNifti3d(filePath, label) {
  const raw = await readFile(filePath);
  let vol;
  try {
    vol = readNiftiVolume(raw, {
      decompress: boundedGunzip,
      maxDecompressedBytes: MAX_DECOMPRESSED_NIFTI_BYTES,
    });
  } catch (firstErr) {
    try {
      const inflated = raw[0] === 0x1f && raw[1] === 0x8b ? boundedGunzip(raw) : raw;
      vol = readVolume(inflated.buffer.slice(inflated.byteOffset, inflated.byteOffset + inflated.byteLength));
    } catch (fallbackErr) {
      throw new Error(
        `Could not read ${label}: ${firstErr?.message || firstErr} (fallback: ${fallbackErr?.message || fallbackErr})`,
      );
    }
  }
  if (!vol || !vol.dims || vol.dims.length !== 3 || (vol.dims[3] && vol.dims[3] > 1)) {
    throw new Error(`${basename(filePath)} must be a single 3D volume.`);
  }
  const volume = {
    data: vol.data instanceof Float32Array ? vol.data : Float32Array.from(vol.data),
    dims: [vol.dims[0], vol.dims[1], vol.dims[2]],
    affine: vol.affine.map((r) => Array.from(r)),
  };
  validateVolume(volume, label);
  return { volume, size: raw.byteLength };
}

function writeInt16Nifti({ data, dims, affine }, description = '') {
  const buffer = new ArrayBuffer(352 + data.length * 2);
  const v = new DataView(buffer);
  v.setInt32(0, 348, true);
  v.setInt16(40, 3, true);
  for (let a = 0; a < 7; a += 1) v.setInt16(42 + a * 2, dims[a] || 1, true);
  v.setInt16(70, 4, true); // NIFTI_TYPE_INT16
  v.setInt16(72, 16, true);
  v.setFloat32(76, 1, true);
  for (let a = 0; a < 3; a += 1) {
    v.setFloat32(80 + a * 4, Math.hypot(...affine.slice(0, 3).map((r) => r[a])), true);
  }
  v.setFloat32(108, 352, true);
  v.setFloat32(112, 1, true);
  v.setUint8(123, 2);
  v.setInt16(254, 1, true);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      v.setFloat32(280 + 16 * r + 4 * c, affine[r][c], true);
    }
  }
  new Uint8Array(buffer, 148, 80).set(new TextEncoder().encode(description).slice(0, 79));
  new Uint8Array(buffer, 344, 4).set([110, 43, 49, 0]);
  for (let i = 0; i < data.length; i += 1) v.setInt16(352 + i * 2, data[i], true);
  return buffer;
}

function serializeNiftiGz(data, dims, affine, descrip) {
  const raw = data instanceof Int16Array
    ? writeInt16Nifti({ data, dims, affine }, descrip)
    : writeVolume({ data, dims, affine }, descrip);
  return gzipSync(new Uint8Array(raw));
}

function countNonZero(mask) {
  if (!mask) return 0;
  let c = 0;
  for (let i = 0; i < mask.length; i += 1) if (mask[i]) c += 1;
  return c;
}

function detectSequenceKind(filename) {
  const lower = String(filename || '').toLowerCase();
  if (/\bswi\b|suscept/.test(lower)) return 'swi';
  if (/t2star|t2\*|gre|heme|hemo|ffe|mffe/.test(lower)) return 't2star-gre';
  if (/flair/.test(lower)) return 'flair';
  return null;
}

export async function analyzeAriaReport({
  output,
  flair = null,
  baselineFlair = null,
  hemo = null,
  baselineHemo = null,
  referenceLabel = 'leqembi',
  cmbFolds = 1,
  cmbThreshold = 0.5,
  ariaEZThreshold = 2.5,
  useFlamesWmh = false,
  computeMniLocation = true,
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineDefault(),
  reportPath = null,
  onProgress = () => {},
  signal,
} = {}) {
  if (!output) throw new Error('An output directory is required.');
  if (!flair && !hemo) {
    throw new Error('Provide at least one follow-up FLAIR (--flair) or T2*-GRE/SWI (--hemo) scan.');
  }
  if (!['leqembi', 'kisunla'].includes(referenceLabel)) {
    throw new Error(`Invalid --reference-label "${referenceLabel}"; expected leqembi or kisunla.`);
  }
  if (![1, 3, 5].includes(cmbFolds)) {
    throw new Error(`Invalid --cmb-folds ${cmbFolds}; expected 1, 3, or 5.`);
  }
  if (!Number.isFinite(cmbThreshold) || cmbThreshold < 0.1 || cmbThreshold > 0.95) {
    throw new Error(`Invalid --cmb-threshold ${cmbThreshold}; expected 0.1..0.95.`);
  }
  if (!Number.isFinite(ariaEZThreshold) || ariaEZThreshold < 1.5 || ariaEZThreshold > 5.0) {
    throw new Error(`Invalid --aria-e-z-threshold ${ariaEZThreshold}; expected 1.5..5.0.`);
  }

  const started = performance.now();
  const intraOpNumThreads = threads ?? Math.max(1, Math.min(8, availableParallelism()));
  const sessionOptions = {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
    intraOpNumThreads,
    interOpNumThreads: 1,
  };
  const assetOpts = { cacheDir, offline, onProgress, signal };
  const modelsUsed = [];
  const warnings = [];
  const registrationInfo = {};

  onProgress('Reading input volumes');
  const [flairIn, blFlairIn, hemoIn, blHemoIn] = await Promise.all([
    flair ? readNifti3d(flair, 'follow-up FLAIR') : null,
    baselineFlair ? readNifti3d(baselineFlair, 'baseline FLAIR') : null,
    hemo ? readNifti3d(hemo, 'follow-up T2*/SWI') : null,
    baselineHemo ? readNifti3d(baselineHemo, 'baseline T2*/SWI') : null,
  ]);
  const flairVol = flairIn?.volume ?? null;
  const blFlairVol = blFlairIn?.volume ?? null;
  const hemoVol = hemoIn?.volume ?? null;
  const blHemoVol = blHemoIn?.volume ?? null;

  const flairSpacing = flairVol ? voxelSpacingMm(flairVol.affine) : null;
  const hemoSpacing = hemoVol ? voxelSpacingMm(hemoVol.affine) : null;
  warnings.push(
    ...checkAriaProtocolWarnings({
      flairMeta: flair ? { sequenceKind: detectSequenceKind(basename(flair)) } : null,
      hemoMeta: hemo ? { sequenceKind: detectSequenceKind(basename(hemo)) } : null,
      baselineHemoMeta: baselineHemo ? { sequenceKind: detectSequenceKind(basename(baselineHemo)) } : null,
      flairSpacingMm: flairSpacing,
      hemoSpacingMm: hemoSpacing,
    }),
  );

  let greedyApiPromise = null;
  const getGreedy = () => {
    greedyApiPromise ??= loadGreedySingleThread();
    return greedyApiPromise;
  };

  let synthstripBytes = null;
  const runBrainMask = async (volume, label) => {
    onProgress(`Extracting brain mask (${label}) with SynthStrip`);
    const result = await runSynthstrip({
      volume,
      loadModel: async () => {
        if (!synthstripBytes) {
          const path = await ensureAsset(SYNTHSTRIP, assetOpts);
          synthstripBytes = await readFile(path);
        }
        return { bytes: synthstripBytes, hash: SYNTHSTRIP.sha256 };
      },
      createSession: (bytes) => ort.InferenceSession.create(bytes, sessionOptions),
      Tensor: ort.Tensor,
    });
    if (!modelsUsed.some((m) => m.id === 'synthstrip')) {
      modelsUsed.push({ id: 'synthstrip', file: SYNTHSTRIP.filename, sha256: SYNTHSTRIP.sha256, license: 'Apache-2.0' });
    }
    return Uint8Array.from(result.mask.data, (v) => (v ? 1 : 0));
  };

  const runRigid = async (fixedVolume, movingVolume, label, reslice = true, resliceCoverage = false) => {
    onProgress(`Rigidly registering ${label} with Greedy`);
    const api = await getGreedy();
    const fixedNii = new Uint8Array(writeVolume(fixedVolume, 'fixed'));
    const movingNii = new Uint8Array(writeVolume(movingVolume, 'moving'));
    const matrix = registerRigidGreedy({ api, fixed: fixedNii, moving: movingNii, iterations: '100x50x10' });
    let reslicedData = null;
    let coverageData = null;
    if (reslice) {
      const outBytes = resliceAffineGreedy({
        api,
        fixed: fixedNii,
        moving: movingNii,
        matrix,
        interpolation: 'linear',
        fill: 0,
      });
      reslicedData = Float32Array.from(readVolume(outBytes.slice().buffer).data);
      if (resliceCoverage) {
        const ones = new Float32Array(movingVolume.data.length).fill(1);
        const onesNii = new Uint8Array(writeVolume({ ...movingVolume, data: ones }, 'fov'));
        const covBytes = resliceAffineGreedy({
          api,
          fixed: fixedNii,
          moving: onesNii,
          matrix,
          interpolation: 'linear',
          fill: 0,
        });
        coverageData = Float32Array.from(readVolume(covBytes.slice().buffer).data);
      }
    }
    return { matrix, reslicedData, coverageData };
  };

  const resliceMask = async (fixedVolume, movingMaskVolume, matrix) => {
    const api = await getGreedy();
    const fixedNii = new Uint8Array(writeVolume(fixedVolume, 'fixed'));
    const movingMaskNii = new Uint8Array(writeVolume(movingMaskVolume, 'mask'));
    const outBytes = resliceAffineGreedy({
      api,
      fixed: fixedNii,
      moving: movingMaskNii,
      matrix,
      interpolation: 'nearest',
      fill: 0,
    });
    return Uint8Array.from(readVolume(outBytes.slice().buffer).data, (v) => (v >= 0.5 ? 1 : 0));
  };

  const runFlames = async (volume, brainMask, label) => {
    onProgress(`Running FLAMeS WMH filter (${label})`);
    const { volume: netVol, resampledFrom } = toNetworkResolution(volume, { skullStripped: false });
    let netMask = brainMask;
    if (resampledFrom) {
      const mVol = { data: Float32Array.from(brainMask, (v) => (v ? 1 : 0)), dims: volume.dims, affine: volume.affine };
      const res = resampleFromTo(mVol, netVol.dims, netVol.affine, 0);
      netMask = Uint8Array.from(res.data, (v) => (v >= 0.5 ? 1 : 0));
    }
    const foldAsset = FLAMES_FOLDS[0];
    const foldPath = await ensureAsset(foldAsset, assetOpts);
    const foldBytes = await readFile(foldPath);
    const result = await runFolds({
      volume: netVol,
      brainMask: netMask,
      folds: 1,
      loadModel: async () => foldBytes,
      createSession: (bytes) => ort.InferenceSession.create(bytes, sessionOptions),
      Tensor: ort.Tensor,
    });
    let probNative = result.probability;
    if (resampledFrom) {
      probNative = resampleFromTo(
        { data: result.probability, dims: netVol.dims, affine: netVol.affine },
        volume.dims,
        volume.affine,
        1,
      ).data;
    }
    const mask = new Uint8Array(probNative.length);
    for (let i = 0; i < mask.length; i += 1) if (probNative[i] >= 0.5) mask[i] = 1;
    if (!modelsUsed.some((m) => m.id === 'flames-fold0')) {
      modelsUsed.push({ id: 'flames-fold0', file: foldAsset.filename, sha256: foldAsset.sha256, license: 'CC-BY-4.0' });
    }
    return mask;
  };

  // --- Stage 1: ARIA-E (FLAIR) ---
  let flairBrainMask = null;
  let flairComparable = true;
  let flairComparisonRun = false;
  let ariaESites = [];
  let ariaEMaskBytes = null;
  let flairChangeMapBytes = null;

  if (flairVol) {
    flairBrainMask = await runBrainMask(flairVol, 'FLAIR');
    if (blFlairVol) {
      const reg = await runRigid(flairVol, blFlairVol, 'baseline FLAIR', true, true);
      registrationInfo.flairRigidMatrix = reg.matrix;
      const flairSliceAngleDeg = computeSlicePlaneAngleDeg(
        flairVol.affine,
        blFlairVol.affine,
        parseGreedyMatrix(reg.matrix),
      );
      registrationInfo.flairSlicePlaneAngleDeg = flairSliceAngleDeg;
      const maxFlairSliceMm = Math.max(...flairSpacing);
      if (flairSliceAngleDeg >= 5 && (maxFlairSliceMm >= 1.5 * Math.min(...flairSpacing) || flairSliceAngleDeg >= 8)) {
        warnings.push(
          `Baseline and follow-up FLAIR slice planes differ by ${flairSliceAngleDeg.toFixed(1)}° (slice thickness ${maxFlairSliceMm.toFixed(1)} mm); oblique reslicing reduces longitudinal sensitivity and specificity.`,
        );
      }
      let blWmhMask = null;
      let fuWmhMask = null;
      if (useFlamesWmh) {
        blWmhMask = await runFlames({ data: reg.reslicedData, dims: flairVol.dims, affine: flairVol.affine }, flairBrainMask, 'baseline FLAIR');
        fuWmhMask = await runFlames(flairVol, flairBrainMask, 'follow-up FLAIR');
      }
      const det = detectLongitudinalAriaE({
        followupVolume: flairVol,
        registeredBaselineData: reg.reslicedData,
        baselineCoverageData: reg.coverageData,
        slicePlaneAngleDeg: flairSliceAngleDeg,
        brainMask: flairBrainMask,
        baselineWmhMask: blWmhMask,
        followupWmhMask: fuWmhMask,
        options: { zThreshold: ariaEZThreshold },
      });
      flairComparable = Boolean(det.comparable);
      flairComparisonRun = flairComparable;
      if (!flairComparable) {
        warnings.push(det.incomparableReason || 'Baseline and follow-up FLAIR had insufficient overlap for longitudinal comparison.');
      }
      ariaESites = det.sites;
      ariaEMaskBytes = serializeNiftiGz(det.siteLabelMask, flairVol.dims, flairVol.affine, 'ARIA-E candidate sites');
      flairChangeMapBytes = serializeNiftiGz(det.changeZMap, flairVol.dims, flairVol.affine, 'Longitudinal FLAIR change Z-map');
    } else if (useFlamesWmh) {
      const fuWmhMask = await runFlames(flairVol, flairBrainMask, 'follow-up FLAIR');
      const ext = extractSingleTimepointFlairFindings(fuWmhMask, flairVol.dims, flairVol.affine, { source: 'flames-wmh' });
      ariaESites = ext.sites;
      ariaEMaskBytes = serializeNiftiGz(ext.siteLabelMask, flairVol.dims, flairVol.affine, 'FLAMeS FLAIR hyperintensity regions');
    }
  }

  // --- Stage 2: ARIA-H (T2*-GRE / SWI) ---
  let hemoBrainMask = null;
  let hemoComparable = true;
  let hemoMatchingRun = false;
  let hemoToFlairGreedyText = null;
  let ariaHMicro = [];
  let baselineMicrobleedCount = null;
  let ariaHSiderosis = [];
  let cmbLabelMaskBytes = null;
  let cmbProbMapBytes = null;
  let siderosisMaskBytes = null;

  const runShivaOnVolume = async (volume, brainMask, label) => {
    const foldCount = Math.max(1, Math.min(SHIVA_CMB_FOLDS.length, cmbFolds));
    const { probMap } = await segmentMicrobleeds({
      volume,
      brainMask,
      foldCount,
      runFold: async (foldIdx, tensor, shape) => {
        const asset = SHIVA_CMB_FOLDS[foldIdx];
        onProgress(`Running SHIVA-CMB v5 (${label}, fold ${foldIdx + 1}/${foldCount})`);
        const modelPath = await ensureAsset(asset, assetOpts);
        const session = await ort.InferenceSession.create(modelPath, sessionOptions);
        let inputTensor = null;
        let outputs = null;
        try {
          inputTensor = new ort.Tensor('float32', tensor, shape);
          outputs = await session.run({ [session.inputNames[0]]: inputTensor });
          const out = outputs[session.outputNames[0]];
          if (!modelsUsed.some((m) => m.id === asset.id)) {
            modelsUsed.push({ id: asset.id, file: asset.filename, sha256: asset.sha256, license: asset.license });
          }
          return out.data instanceof Float32Array ? Float32Array.from(out.data) : Float32Array.from(out.data);
        } finally {
          inputTensor?.dispose();
          if (outputs) {
            for (const val of Object.values(outputs)) val?.dispose?.();
          }
          await session.release();
        }
      },
    });
    return probMap;
  };

  if (hemoVol) {
    if (flairVol && flairBrainMask) {
      const regH2F = await runRigid(flairVol, hemoVol, 'T2*/SWI to FLAIR', false);
      hemoToFlairGreedyText = regH2F.matrix;
      registrationInfo.hemoToFlairRigidMatrix = regH2F.matrix;
      hemoBrainMask = await resliceMask(
        hemoVol,
        { data: Float32Array.from(flairBrainMask), dims: flairVol.dims, affine: flairVol.affine },
        invertGreedyMatrix(regH2F.matrix),
      );
    } else {
      hemoBrainMask = await runBrainMask(hemoVol, 'T2*/SWI');
    }
    const hemoMaskVoxels = countNonZero(hemoBrainMask);
    if (hemoMaskVoxels < 1000) {
      hemoComparable = false;
      warnings.push(`Follow-up T2*/SWI brain mask coverage is too small (${hemoMaskVoxels} voxels); verify scan orientation.`);
    }

    const fuProb = await runShivaOnVolume(hemoVol, hemoBrainMask, 'Follow-up T2*/SWI');
    const fuExt = extractMicrobleedFindings({
      probMap: fuProb,
      dims: hemoVol.dims,
      affine: hemoVol.affine,
      brainMask: hemoBrainMask,
      options: { threshold: cmbThreshold },
      visit: 'followup',
    });
    ariaHMicro = fuExt.findings;
    cmbLabelMaskBytes = serializeNiftiGz(fuExt.labelMask, hemoVol.dims, hemoVol.affine, 'SHIVA-CMB microhemorrhage candidates');
    cmbProbMapBytes = serializeNiftiGz(fuProb, hemoVol.dims, hemoVol.affine, 'SHIVA-CMB probability map');

    let regBlHemoData = null;
    if (blHemoVol) {
      const regH = await runRigid(hemoVol, blHemoVol, 'baseline T2*/SWI', true);
      registrationInfo.hemoRigidMatrix = regH.matrix;
      regBlHemoData = regH.reslicedData;
      const blMask = await resliceMask(
        blHemoVol,
        { data: Float32Array.from(hemoBrainMask), dims: hemoVol.dims, affine: hemoVol.affine },
        invertGreedyMatrix(regH.matrix),
      );
      const blMaskVoxels = countNonZero(blMask);
      if (blMaskVoxels < 1000) {
        hemoComparable = false;
        warnings.push(`Baseline T2*/SWI transferred brain mask coverage is too small (${blMaskVoxels} voxels).`);
      } else {
        const blProb = await runShivaOnVolume(blHemoVol, blMask, 'Baseline T2*/SWI');
        const blExt = extractMicrobleedFindings({
          probMap: blProb,
          dims: blHemoVol.dims,
          affine: blHemoVol.affine,
          brainMask: blMask,
          options: { threshold: cmbThreshold },
          visit: 'baseline',
        });
        baselineMicrobleedCount = blExt.findings.filter((f) => !f.possibleMacrohemorrhage).length;
        const baselineToFollowup = invertAffine4(parseGreedyMatrix(regH.matrix));
        ariaHMicro = matchLongitudinalMicrobleeds({
          followupFindings: ariaHMicro,
          baselineFindings: blExt.findings,
          baselineToFollowupMatrix: baselineToFollowup,
        });
        hemoMatchingRun = true;
      }
    }

    onProgress('Scanning cortical shell for superficial siderosis candidates');
    const css = detectSiderosisCandidates({
      followupVolume: hemoVol,
      brainMask: hemoBrainMask,
      registeredBaselineData: hemoComparable ? regBlHemoData : null,
      microbleedMask: fuExt.labelMask,
    });
    if (blHemoVol && hemoComparable && !css.comparable) {
      hemoComparable = false;
      warnings.push('Insufficient baseline-to-follow-up cortical overlap on T2*/SWI.');
    }
    ariaHSiderosis = css.candidates;
    if (ariaHSiderosis.length > 0) {
      siderosisMaskBytes = serializeNiftiGz(css.labelMask, hemoVol.dims, hemoVol.affine, 'Superficial siderosis candidates');
    }
  }

  // --- Stage 3: Optional MNI152 localization ---
  let mniUsed = false;
  if (computeMniLocation && (ariaESites.length || ariaHMicro.length || ariaHSiderosis.length)) {
    try {
      onProgress('Aligning brain to MNI ICBM152 for anatomical localization');
      const api = await getGreedy();
      const [tplPath, lobesPath, latPath] = await Promise.all([
        ensureAsset(MNI_ASSETS.template, assetOpts),
        ensureAsset(MNI_ASSETS.lobes, assetOpts),
        ensureAsset(MNI_ASSETS.lateralisation, assetOpts),
      ]);
      const tplNii = boundedGunzip(await readFile(tplPath));
      const lobesVol = readVolume(boundedGunzip(await readFile(lobesPath)).slice().buffer);
      const latVol = readVolume(boundedGunzip(await readFile(latPath)).slice().buffer);
      const anchorVol = flairVol || hemoVol;
      const anchorMask = flairVol ? flairBrainMask : hemoBrainMask;
      const masked = new Float32Array(anchorVol.data.length);
      for (let i = 0; i < masked.length; i += 1) {
        masked[i] = !anchorMask || anchorMask[i] ? anchorVol.data[i] : 0;
      }
      const movingNii = new Uint8Array(writeVolume({ ...anchorVol, data: masked }, 'brain-masked'));
      const mniToNativeText = registerAffineGreedy({
        api,
        fixed: new Uint8Array(tplNii),
        moving: movingNii,
        iterations: '100x50x10',
      });
      const nativeToMniMatrix = invertAffine4(parseGreedyMatrix(mniToNativeText));
      const atlasCtx = {
        atlasDims: lobesVol.dims,
        atlasAffine: lobesVol.affine,
        lobesData: Uint8Array.from(lobesVol.data),
        latData: Uint8Array.from(latVol.data),
      };
      if (flairVol && ariaESites.length) {
        ariaESites = annotateFindingLocations(ariaESites, { nativeToMniMatrix, ...atlasCtx });
      }
      if (hemoVol && (ariaHMicro.length || ariaHSiderosis.length)) {
        let hemoToMni = nativeToMniMatrix;
        if (flairVol && hemoToFlairGreedyText) {
          const hemoToFlair = invertAffine4(parseGreedyMatrix(hemoToFlairGreedyText));
          hemoToMni = multiplyAffine4(nativeToMniMatrix, hemoToFlair);
        }
        ariaHMicro = annotateFindingLocations(ariaHMicro, { nativeToMniMatrix: hemoToMni, ...atlasCtx });
        ariaHSiderosis = annotateFindingLocations(ariaHSiderosis, { nativeToMniMatrix: hemoToMni, ...atlasCtx });
      }
      mniUsed = true;
    } catch (err) {
      warnings.push(`MNI152 localization skipped (${err?.message || err}); native RAS coordinates are reported.`);
    }
  }

  const elapsedSeconds = Number(((performance.now() - started) / 1000).toFixed(1));
  const seedParts = [
    flairVol ? `f:${flairVol.dims.join('x')}:${flairIn.size}` : '',
    blFlairVol ? `bf:${blFlairVol.dims.join('x')}:${blFlairIn.size}` : '',
    hemoVol ? `h:${hemoVol.dims.join('x')}:${hemoIn.size}` : '',
    blHemoVol ? `bh:${blHemoVol.dims.join('x')}:${blHemoIn.size}` : '',
  ].join('|');

  const built = buildAriaReport({
    caseId: pseudonymousCaseId(seedParts),
    inputs: {
      hasFlair: Boolean(flairVol),
      hasBaselineFlair: Boolean(blFlairVol),
      hasHemo: Boolean(hemoVol),
      hasBaselineHemo: Boolean(blHemoVol),
      flairComparisonRun: Boolean(blFlairVol && flairComparisonRun),
      hemoMatchingRun: Boolean(blHemoVol && hemoMatchingRun && hemoComparable),
      baselineMicrobleedCount,
      geometry: {
        flair: flairVol ? { dims: flairVol.dims, spacingMm: flairSpacing.map((v) => Number(v.toFixed(3))) } : null,
        hemo: hemoVol ? { dims: hemoVol.dims, spacingMm: hemoSpacing.map((v) => Number(v.toFixed(3))) } : null,
      },
    },
    findings: {
      ariaE: ariaESites,
      ariaHMicrohemorrhages: ariaHMicro,
      ariaHSiderosis,
    },
    review: {
      referenceLabel,
      flairComparable,
      hemoComparable,
    },
    warnings,
    models: modelsUsed,
    parameters: {
      referenceLabel,
      cmbFolds,
      cmbThreshold,
      ariaEZThreshold,
      useFlamesWmh,
      computeMniLocation,
      threads: intraOpNumThreads,
      elapsedSeconds,
    },
    registration: registrationInfo,
    mniUsed,
  });

  const outDir = resolve(output);
  await mkdir(outDir, { recursive: true });
  const artifacts = [];

  const writeOut = async (role, filename, bytes, mediaType) => {
    const dest = join(outDir, filename);
    await writeFile(dest, bytes);
    artifacts.push({ role, path: dest, mediaType });
  };

  if (cmbLabelMaskBytes) await writeOut('cmbLabelMask', 'aria_cmb_label_mask.nii.gz', cmbLabelMaskBytes, 'application/gzip');
  if (cmbProbMapBytes) await writeOut('cmbProbMap', 'aria_cmb_prob_map.nii.gz', cmbProbMapBytes, 'application/gzip');
  if (siderosisMaskBytes) await writeOut('siderosisMask', 'aria_siderosis_mask.nii.gz', siderosisMaskBytes, 'application/gzip');
  if (ariaEMaskBytes) await writeOut('ariaEMask', 'aria_e_mask.nii.gz', ariaEMaskBytes, 'application/gzip');
  if (flairChangeMapBytes) await writeOut('flairChangeMap', 'aria_flair_change_zmap.nii.gz', flairChangeMapBytes, 'application/gzip');

  await writeOut('reportJson', 'aria_report.json', `${JSON.stringify(built.report, null, 2)}\n`, 'application/json');
  await writeOut('reportMarkdown', 'aria_report.md', built.markdown, 'text/markdown');
  await writeOut('findingsTsv', 'aria_findings.tsv', built.findingsTsv, 'text/tab-separated-values');
  await writeOut('summaryTsv', 'aria_summary.tsv', built.summaryTsv, 'text/tab-separated-values');

  const reportObj = {
    schemaVersion: 1,
    app: 'aria-report',
    operation: 'analyze',
    parameters: built.report.parameters,
    summary: {
      overall_grade: built.report.grades.overall.grade,
      aria_e_sites: ariaESites.length,
      aria_h_microhemorrhages: ariaHMicro.length,
      aria_h_siderosis_candidates: ariaHSiderosis.length,
      mni_used: mniUsed,
      warnings: warnings.length,
      elapsed_s: elapsedSeconds,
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
