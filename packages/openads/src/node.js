// Node.js execution and verified asset cache driver for @neurodesk/openads.
// Runs SynthStrip skull-stripping, ANTs WASM MNI152 registration, DAGMNet DWI stroke
// core segmentation, native-space back-projection, JHU-ICBM atlas quantification,
// 29 Random Forest ONNX classifiers, exact TreeSHAP, and StrokeView cohort projection.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzipSync } from 'node:zlib';
import { claimOutputDir } from '@neurodesk/node-drivers/output-dir';
import { inflateNifti } from '@neurodesk/registration';
import { loadRegistration } from '@neurodesk/registration/node';
import { runSynthstrip } from '@neurodesk/synthstrip';
import { SYNTHSTRIP_MODEL } from '@neurodesk/synthstrip/model';
import packageJson from '../package.json' with { type: 'json' };
import {
  ASSETS,
  ATLAS_SPECS,
  MANIFEST,
  OPENADS_LIMITATION_NOTICE,
  VENTRICLES_SPEC,
  assetByPath,
  assertMatchingGeometry,
  buildLesionLoadCsv,
  buildQfvCsv,
  buildRadiologicalReportText,
  buildRfFeatureRequests,
  cohortSummaryCsv,
  computeAtlasOverlap,
  computeIcvMl,
  computeLesionVolumes,
  computeQfvVectors,
  computeVentricleFeatures,
  decodeForestBinary,
  evaluateAtlasShap,
  extractDwiB0From4D,
  extractFrame3D,
  loadNifti4DBytes,
  loadNifti4DRawBytes,
  loadNiftiBytes,
  maskVolume,
  parseBvals,
  prepareDwiAdc,
  projectSubjectOntoCohort,
  resolveAdcBValue,
  runDagmnetDwi,
  summarizeNeighborPhenotypes,
  writeNiftiFloat32,
  writeNiftiGz,
} from './index.js';

process.env.ORT_DISABLE_TELEMETRY = '1';
const ort = await import('onnxruntime-node');

export { ASSETS, MANIFEST };

const IDENTITY_MODEL = Buffer.from('CAc6NwoQCgF4EgF5IghJZGVudGl0eRIBZ1oPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAFCAhAN', 'base64');

export const ALL_ASSETS = Object.freeze([
  SYNTHSTRIP_MODEL,
  ...ASSETS,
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
  const envDir = process.env.NEURODESK_OPENADS_MODEL_DIR;
  if (envDir !== undefined && envDir.trim()) return envDir.trim();
  return join(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'neurodesk',
    'openads',
    installedDigest(ALL_ASSETS).slice(0, 16),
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
    throw new Error(`${asset.filename} is missing from offline model directory ${dir}. Run "openads download-models" while online.`);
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
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function downloadModels({ cacheDir = defaultCacheDir(), onProgress = () => {}, signal } = {}) {
  const paths = [];
  for (const asset of ALL_ASSETS) {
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
  let presentCount = 0;
  for (const asset of ALL_ASSETS) {
    try {
      if (await verifiedFile(join(dir, asset.filename), asset)) presentCount += 1;
    } catch {
      // missing or invalid
    }
  }
  return {
    app: 'openads',
    version: packageJson.version,
    executable: process.execPath,
    node: process.version,
    onnxRuntime: ort.env.versions.node,
    platform: process.platform,
    arch: process.arch,
    threads: intraOpNumThreads,
    cacheDir: dir,
    assetsTotal: ALL_ASSETS.length,
    assetsPresent: presentCount,
  };
}

function flatToMat4(flat) {
  return [
    [flat[0], flat[1], flat[2], flat[3]],
    [flat[4], flat[5], flat[6], flat[7]],
    [flat[8], flat[9], flat[10], flat[11]],
    [flat[12], flat[13], flat[14], flat[15]],
  ];
}

function openAdsAffineArgs(fixed, moving, prefix, out) {
  return [
    '--dimensionality', '3',
    '--float', '1',
    '--random-seed', '42',
    '-r', `[${fixed},${moving},1]`,
    '--metric', `mattes[${fixed},${moving},1,32,regular,0.2]`,
    '--transform', 'Affine[0.25]',
    '--convergence', '2100x1200x1200x10',
    '--smoothing-sigmas', '3x2x1x0',
    '--shrink-factors', '6x4x2x1',
    '-u', '0',
    '-z', '1',
    '--output', `[${prefix},${out}]`,
    '-x', '[NA,NA]',
    '--write-composite-transform', '0',
  ];
}

function openAdsSynArgs(fixed, moving, prefix, out) {
  return [
    '--dimensionality', '3',
    '--float', '1',
    '--random-seed', '42',
    '-r', `[${fixed},${moving},1]`,
    '--metric', `mattes[${fixed},${moving},1,32,regular,0.2]`,
    '--transform', 'Affine[0.25]',
    '--convergence', '2100x1200x1200x0',
    '--smoothing-sigmas', '3x2x1x0',
    '--shrink-factors', '4x2x2x1',
    '-x', '[NA,NA]',
    '--metric', `mattes[${fixed},${moving},1,32]`,
    '--transform', 'SyN[0.2,3,0]',
    '--convergence', '[60x30x15,1e-7,8]',
    '--smoothing-sigmas', '2x1x0',
    '--shrink-factors', '4x2x1',
    '-u', '0',
    '-z', '1',
    '--output', `[${prefix},${out}]`,
    '-x', '[NA,NA]',
    '--write-composite-transform', '0',
  ];
}

function capturingLog(onLog, run) {
  const { log, error } = console;
  console.log = onLog;
  console.error = onLog;
  try {
    return run();
  } finally {
    console.log = log;
    console.error = error;
  }
}

function ensureGzipped(bytes) {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b ? bytes : gzipSync(bytes);
}

function toUint8MaskBytes(vol) {
  const u8 = new Float32Array(vol.voxels.length);
  for (let i = 0; i < vol.voxels.length; i++) u8[i] = vol.voxels[i] > 0.5 ? 1 : 0;
  return writeNiftiGz({ ...vol, voxels: u8 });
}

function niftiStemPath(filePath) {
  return resolve(filePath).replace(/\.nii(\.gz)?$/i, '');
}

async function readSidecarTexts(imagePath, { explicitBval = null, explicitJson = null } = {}) {
  const stem = niftiStemPath(imagePath);
  const bvalPath = explicitBval ? resolve(explicitBval) : `${stem}.bval`;
  const jsonPath = explicitJson ? resolve(explicitJson) : `${stem}.json`;
  const bvalText = (explicitBval || existsSync(bvalPath)) ? await readFile(bvalPath, 'utf8') : null;
  const jsonText = (explicitJson || existsSync(jsonPath)) ? await readFile(jsonPath, 'utf8') : null;
  return {
    bvalText,
    bvalName: bvalText != null ? basename(bvalPath) : null,
    jsonText,
    jsonName: jsonText != null ? basename(jsonPath) : null,
  };
}

async function tryRead4DBvals(dwi, bval, nt) {
  if (nt <= 1) return null;
  const bvalPath = bval ? resolve(bval) : `${niftiStemPath(dwi)}.bval`;
  if (!bval && !existsSync(bvalPath)) return null;
  try {
    const parsed = parseBvals(await readFile(bvalPath, 'utf8'));
    return parsed.length === nt ? parsed : null;
  } catch {
    return null;
  }
}

export async function resolveCliDwiAdc({
  dwi,
  b0 = null,
  adc = null,
  bval = null,
  dwiJson = null,
  b0Json = null,
  bValue = null,
  b0Value = null,
}) {
  const dwiRawBuf = new Uint8Array(await readFile(resolve(dwi)));
  const rawFixedBytes = writeNiftiFloat32(extractFrame3D(await loadNifti4DRawBytes(dwiRawBuf), 0));
  const vol4d = await loadNifti4DBytes(dwiRawBuf);
  const nt = vol4d.dims[3];
  const adcInput = adc ? await loadNiftiBytes(new Uint8Array(await readFile(resolve(adc)))) : null;
  const b0Input = b0 ? await loadNiftiBytes(new Uint8Array(await readFile(resolve(b0)))) : null;

  if (adcInput) {
    const extracted = extractDwiB0From4D(vol4d, await tryRead4DBvals(dwi, bval, nt));
    const prep = prepareDwiAdc({ dwi: extracted.dwi, adc: adcInput });
    return { rawFixedBytes, prep, adcInfo: { source: 'supplied' }, adcMeta: { adc_source: 'supplied' } };
  }

  const hasSeparateB0 = Boolean(b0Input);
  if (!hasSeparateB0 && nt === 1) {
    throw new Error('Provide an ADC image or a b0 volume alongside DWI so ADC can be computed.');
  }
  const dwiSidecars = bValue == null || (nt > 1 && !hasSeparateB0 && b0Value == null)
    ? await readSidecarTexts(dwi, { explicitBval: bval, explicitJson: dwiJson })
    : null;
  const b0Sidecars = hasSeparateB0 && b0Value == null
    ? await readSidecarTexts(b0, { explicitJson: b0Json })
    : null;

  const resolvedB = resolveAdcBValue({
    explicitBHigh: bValue,
    explicitBLow: b0Value,
    nt,
    hasSeparateB0,
    dwiSidecars,
    b0Sidecars,
    context: 'cli',
  });
  const extracted = extractDwiB0From4D(vol4d, resolvedB.bvals4d ?? await tryRead4DBvals(dwi, bval, nt));
  const prep = prepareDwiAdc({
    dwi: extracted.dwi,
    b0: b0Input || extracted.b0,
    adc: null,
    bvalue: resolvedB.bHigh,
    bLow: resolvedB.bLow,
    checkSwap: Boolean(extracted.checkSwap && !b0Input),
  });
  const shells = resolvedB.shells ?? extracted.shells ?? null;
  const adcInfo = {
    source: 'computed',
    bHigh: resolvedB.bHigh,
    highSource: resolvedB.highSource,
    bLow: resolvedB.bLow,
    lowSource: resolvedB.lowSource,
    deltaB: resolvedB.deltaB,
    ...(shells ? { shells } : {}),
  };
  const adcMeta = {
    adc_source: 'computed',
    b_value_high: resolvedB.bHigh,
    b_value_high_source: resolvedB.highSource,
    b_value_low: resolvedB.bLow,
    b_value_low_source: resolvedB.lowSource,
    b_value_delta: resolvedB.deltaB,
    ...(shells ? { b_value_shells: shells } : {}),
  };
  return { rawFixedBytes, prep, adcInfo, adcMeta };
}

export async function runOpenAds({
  dwi = null,
  b0 = null,
  adc = null,
  bval = null,
  dwiJson = null,
  b0Json = null,
  bValue = null,
  b0Value = null,
  mask = null,
  brainmask = null,
  outputDir,
  runSyn = false,
  runShap = true,
  threshold = 0.5,
  cohortK = 50,
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineDefault(),
  reportPath = null,
  onProgress = () => {},
  signal,
}) {
  if (!outputDir) throw new Error('An output directory is required.');
  if (!dwi && !mask) throw new Error('Supply either a native DWI scan or a pre-registered MNI152 --mask.');
  const destDir = resolve(outputDir);
  const outputClaim = await claimOutputDir(destDir, { overwrite: true, tool: 'openads' });

  try {

  const numThreads = threads || Math.max(1, availableParallelism());
  const started = performance.now();

  const readVerifiedBytes = async (relPath) => {
    const asset = assetByPath(relPath);
    const localPath = await ensureAsset(asset, { cacheDir, offline, onProgress, signal });
    const buf = await readFile(localPath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  };
  const readVerifiedJson = async (relPath) => JSON.parse(new TextDecoder().decode(await readVerifiedBytes(relPath)));
  const readVerifiedNifti = async (relPath) => loadNiftiBytes(await readVerifiedBytes(relPath));

  let reportLesionVol;
  let reportAdcVol = null;
  let reportBrainMaskVol = null;
  let nativeStrokeGz = null;
  let nativeBrainMaskGz = null;
  let nativeVolumeMl = null;
  let adcInfo = null;
  let adcMeta = null;
  let spaceLabel = 'MNI152';
  let subjectId = 'subject';

  if (mask && !dwi) {
    subjectId = basename(mask).replace(/\.nii(\.gz)?$/i, '') || 'subject';
    onProgress('Loading MNI152 stroke lesion mask…');
    reportLesionVol = await loadNiftiBytes(new Uint8Array(await readFile(resolve(mask))));
    if (adc) {
      reportAdcVol = await loadNiftiBytes(new Uint8Array(await readFile(resolve(adc))));
      assertMatchingGeometry(reportLesionVol, reportAdcVol, 'MNI lesion mask', 'MNI ADC');
    }
    if (brainmask) {
      reportBrainMaskVol = await loadNiftiBytes(new Uint8Array(await readFile(resolve(brainmask))));
      assertMatchingGeometry(reportLesionVol, reportBrainMaskVol, 'MNI lesion mask', 'MNI brain mask');
    }
  } else {
    subjectId = basename(dwi).replace(/\.nii(\.gz)?$/i, '') || 'subject';
    onProgress('Reading native DWI/ADC volumes…');
    const resolvedInput = await resolveCliDwiAdc({ dwi, b0, adc, bval, dwiJson, b0Json, bValue, b0Value });
    const { rawFixedBytes, prep } = resolvedInput;
    adcInfo = resolvedInput.adcInfo;
    adcMeta = resolvedInput.adcMeta;

    onProgress('Running SynthStrip brain extraction…');
    const ssPath = await ensureAsset(SYNTHSTRIP_MODEL, { cacheDir, offline, onProgress, signal });
    const ssBytes = new Uint8Array(await readFile(ssPath));
    const cleanData = new Float32Array(prep.dwi.voxels.length);
    for (let i = 0; i < prep.dwi.voxels.length; i++) {
      cleanData[i] = Number.isFinite(prep.dwi.voxels[i]) ? prep.dwi.voxels[i] : 0;
    }
    const ssResult = await runSynthstrip({
      volume: { dims: prep.dwi.dims, pixdim: prep.dwi.pixdim, data: cleanData, affine: flatToMat4(prep.dwi.affine) },
      loadModel: async () => ({ bytes: ssBytes, hash: SYNTHSTRIP_MODEL.sha256 }),
      createSession: async (bytes) => ort.InferenceSession.create(bytes, {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
        intraOpNumThreads: numThreads,
        interOpNumThreads: 1,
      }),
      Tensor: ort.Tensor,
      signal,
    });
    const brainMask = ssResult.mask.data;
    const dwiBrain = maskVolume(prep.dwi, brainMask);
    const adcBrain = maskVolume(prep.adc, brainMask);
    const brainMaskVol = { ...prep.dwi, voxels: Float32Array.from(brainMask) };

    onProgress('Registering DWI brain mask to MNI152 (ANTs WASM)…');
    const ants = await loadRegistration();
    const affineTemplateBytes = await inflateNifti(await readVerifiedBytes('atlases/JHU_MNI_SS_DWI_mask_to_MNI.nii.gz'));
    const movingMaskBytes = writeNiftiFloat32(brainMaskVol);
    const affRes = capturingLog(onProgress, () => ants.registerWithArgs({
      fixed: affineTemplateBytes,
      moving: movingMaskBytes,
      buildArgs: openAdsAffineArgs,
      transformNames: ['0GenericAffine.mat'],
    }));
    const dwiAffineMat = affRes.transforms['0GenericAffine.mat'];
    if (!dwiAffineMat) throw new Error('ANTs affine registration did not produce a transform.');

    const affMaskVol = await loadNiftiBytes(affRes.warped);
    const affMaskBin = new Uint8Array(affMaskVol.voxels.length);
    for (let i = 0; i < affMaskBin.length; i++) affMaskBin[i] = affMaskVol.voxels[i] > 0.5 ? 1 : 0;

    const affDwiBytes = capturingLog(onProgress, () => ants.applyTransforms({
      fixed: affineTemplateBytes,
      moving: writeNiftiFloat32(dwiBrain),
      transforms: [{ name: 'aff.mat', bytes: dwiAffineMat }],
      interpolation: 'linear',
    }));
    const affAdcBytes = capturingLog(onProgress, () => ants.applyTransforms({
      fixed: affineTemplateBytes,
      moving: writeNiftiFloat32(adcBrain),
      transforms: [{ name: 'aff.mat', bytes: dwiAffineMat }],
      interpolation: 'linear',
    }));
    const affDwiVol = await loadNiftiBytes(affDwiBytes);
    const affAdcVol = await loadNiftiBytes(affAdcBytes);

    onProgress('Running DAGMNet DWI acute stroke segmentation…');
    const dagPath = await ensureAsset(assetByPath('models/dagmnet_dwi_ch3.onnx'), { cacheDir, offline, onProgress, signal });
    const dagSession = await ort.InferenceSession.create(dagPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: numThreads,
      interOpNumThreads: 1,
    });
    let dwiSeg;
    try {
      dwiSeg = await runDagmnetDwi({
        dwi: affDwiVol.voxels,
        adc: affAdcVol.voxels,
        dims: affDwiVol.dims,
        mask: affMaskBin,
        threshold,
        runPass: async (tensorData, shape) => {
          const input = new ort.Tensor('float32', tensorData, shape);
          const outputs = await dagSession.run({ [dagSession.inputNames[0]]: input });
          const out = outputs[dagSession.outputNames[0]];
          const copy = new Float32Array(out.data);
          input.dispose();
          out.dispose();
          return copy;
        },
        onPass: (done, total) => onProgress(`DAGMNet DWI pass ${done}/${total}`),
      });
    } finally {
      await dagSession.release();
    }

    const strokeMniVol = {
      dims: affDwiVol.dims,
      pixdim: affDwiVol.pixdim,
      affine: affDwiVol.affine,
      voxels: Float32Array.from(dwiSeg.mask),
    };

    // Warp stroke core mask and brain mask onto the EXACT raw input DWI grid
    // (preserving native scanner orientation & affine for exact-input DICOM export).
    const strokeNativeRaw = capturingLog(onProgress, () => ants.applyTransforms({
      fixed: rawFixedBytes,
      moving: writeNiftiFloat32(strokeMniVol),
      transforms: [{ name: 'aff.mat', bytes: dwiAffineMat, invert: true }],
      interpolation: 'nearest',
    }));
    const identityTransformBytes = new TextEncoder().encode(
      '#Insight Transform File V1.0\n#Transform 0\nTransform: AffineTransform_double_3_3\nParameters: 1 0 0 0 1 0 0 0 1 0 0 0\nFixedParameters: 0 0 0\n',
    );
    const brainMaskNativeRaw = capturingLog(onProgress, () => ants.applyTransforms({
      fixed: rawFixedBytes,
      moving: movingMaskBytes,
      transforms: [{ name: 'identity.txt', bytes: identityTransformBytes }],
      interpolation: 'nearest',
    }));
    nativeStrokeGz = ensureGzipped(strokeNativeRaw);
    nativeBrainMaskGz = ensureGzipped(brainMaskNativeRaw);

    const strokeNativeVol = await loadNiftiBytes(strokeNativeRaw);
    nativeVolumeMl = computeLesionVolumes(
      strokeNativeVol.voxels,
      strokeNativeVol.dims,
      strokeNativeVol.pixdim,
    ).totalMl;

    reportLesionVol = strokeMniVol;
    reportAdcVol = affAdcVol;
    reportBrainMaskVol = { ...affDwiVol, voxels: Float32Array.from(affMaskBin) };
    spaceLabel = 'MNI152 affine';

    if (runSyn) {
      onProgress('Running ANTs SyN nonlinear warp…');
      const synTemplateBytes = await inflateNifti(await readVerifiedBytes('atlases/JHU_MNI_SS_ADC_ss_to_MNI.nii.gz'));
      const scaledAdc = { ...affAdcVol, voxels: affAdcVol.voxels.map((v) => v * 1000) };
      const synRes = capturingLog(onProgress, () => ants.registerWithArgs({
        fixed: synTemplateBytes,
        moving: writeNiftiFloat32(scaledAdc),
        buildArgs: openAdsSynArgs,
        transformNames: ['0GenericAffine.mat', '1Warp.nii.gz', '1InverseWarp.nii.gz'],
      }));
      if (synRes.transforms['1Warp.nii.gz'] && synRes.transforms['0GenericAffine.mat']) {
        const synTransforms = [
          { name: '1Warp.nii.gz', bytes: synRes.transforms['1Warp.nii.gz'] },
          { name: '0GenericAffine.mat', bytes: synRes.transforms['0GenericAffine.mat'] },
        ];
        reportLesionVol = await loadNiftiBytes(capturingLog(onProgress, () => ants.applyTransforms({
          fixed: synTemplateBytes,
          moving: writeNiftiFloat32(strokeMniVol),
          transforms: synTransforms,
          interpolation: 'nearest',
        })));
        reportAdcVol = await loadNiftiBytes(capturingLog(onProgress, () => ants.applyTransforms({
          fixed: synTemplateBytes,
          moving: writeNiftiFloat32(affAdcVol),
          transforms: synTransforms,
          interpolation: 'linear',
        })));
        reportBrainMaskVol = await loadNiftiBytes(capturingLog(onProgress, () => ants.applyTransforms({
          fixed: synTemplateBytes,
          moving: writeNiftiFloat32(reportBrainMaskVol),
          transforms: synTransforms,
          interpolation: 'nearest',
        })));
        spaceLabel = 'MNI152 affsyn';
      }
    }
  }

  onProgress('Computing JHU-ICBM atlas overlap and 29 RF regional classifiers…');
  const volumes = computeLesionVolumes(reportLesionVol.voxels, reportLesionVol.dims, reportLesionVol.pixdim);
  const icvMl = computeIcvMl(reportBrainMaskVol?.voxels ?? null, reportLesionVol.dims, reportLesionVol.pixdim);

  const atlasStats = {};
  for (const [key, spec] of Object.entries(ATLAS_SPECS)) {
    const [atlasVol, lookup] = await Promise.all([
      readVerifiedNifti(spec.niftiPath),
      readVerifiedJson(spec.lookupPath),
    ]);
    atlasStats[key] = computeAtlasOverlap(
      volumes.binaryMask,
      reportLesionVol.dims,
      atlasVol.voxels,
      atlasVol.dims,
      lookup,
      { maskAffine: reportLesionVol.affine, atlasAffine: atlasVol.affine },
    );
  }

  let ventricles = null;
  if (reportAdcVol && reportBrainMaskVol) {
    const [ventVol, ventLookup] = await Promise.all([
      readVerifiedNifti(VENTRICLES_SPEC.niftiPath),
      readVerifiedJson(VENTRICLES_SPEC.lookupPath),
    ]);
    ventricles = computeVentricleFeatures(
      reportAdcVol.voxels,
      reportBrainMaskVol.voxels,
      reportAdcVol.dims,
      ventVol.voxels,
      ventVol.dims,
      ventLookup,
      VENTRICLES_SPEC.adcThreshold,
      {
        adcAffine: reportAdcVol.affine,
        brainMaskDims: reportBrainMaskVol.dims,
        brainMaskAffine: reportBrainMaskVol.affine,
        ventAffine: ventVol.affine,
      },
    );
  }

  const qfv = computeQfvVectors(atlasStats, volumes.totalMl);
  const rfRequests = buildRfFeatureRequests(atlasStats, volumes.totalMl, reportLesionVol.pixdim, ventricles);

  const runRf = async (req) => {
    const rfPath = await ensureAsset(assetByPath(req.modelPath), { cacheDir, offline, onProgress, signal });
    const session = await ort.InferenceSession.create(rfPath, {
      executionProviders: ['cpu'],
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
    });
    try {
      const input = new ort.Tensor('float32', Float32Array.from(req.features), [1, req.features.length]);
      const outputs = await session.run({ [session.inputNames[0]]: input });
      const labelRaw = Number(outputs[session.outputNames[0]].data[0]);
      const probOut = session.outputNames.length > 1 ? outputs[session.outputNames[1]] : null;
      let prob = null;
      if (probOut?.data && probOut.data.length) {
        prob = probOut.data.length >= 2 ? Number(probOut.data[1]) : Number(probOut.data[0]);
      }
      return {
        predict: labelRaw === 1 ? 'AFFECTED' : 'NORMAL',
        probability: prob != null && Number.isFinite(prob) ? Math.round(prob * 1000) / 1000 : null,
      };
    } finally {
      await session.release();
    }
  };

  const interpretation = { vascular: [], lobe: [], aspects: [] };
  for (const cat of ['vascular', 'lobe', 'aspects']) {
    for (const req of rfRequests[cat]) {
      const res = await runRf(req);
      interpretation[cat].push({
        region: req.region,
        volumeMl: Math.round(req.volumeMl * 1000) / 1000,
        ...res,
      });
    }
  }
  const hydrocephalus = rfRequests.hydrocephalus ? await runRf(rfRequests.hydrocephalus) : null;

  const shap = {};
  if (runShap) {
    onProgress('Computing exact TreeSHAP attributions…');
    for (const [atlasKey, dir, qfvEntry] of [
      ['vascular', 'vascular', qfv.vascular],
      ['lobe', 'lobe', qfv.lobe],
      ['aspects', 'aspects', qfv.aspects],
      ['aspectpc', 'aspectspc', qfv.aspectpc],
    ]) {
      if (!qfvEntry) continue;
      const shapManifest = await readVerifiedJson(`models/aa-shap/${dir}/manifest.json`);
      const forestsByRoi = new Map();
      for (const entry of shapManifest.models) {
        if (entry.kind === 'linear' || !entry.file) continue;
        const buf = await readVerifiedBytes(`models/aa-shap/${dir}/${entry.file}`);
        const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        forestsByRoi.set(entry.roi, decodeForestBinary(ab, entry));
      }
      const qfvMap = new Map([['volml', qfvEntry.logml], ['logvol', qfvEntry.logml]]);
      qfvEntry.labels.forEach((lbl, idx) => qfvMap.set(lbl, qfvEntry.values[idx]));
      shap[atlasKey] = evaluateAtlasShap({ atlasKey, manifest: shapManifest, forestsByRoi, qfvMap });
    }
  }

  onProgress('Projecting onto StrokeView reference cohort…');
  const cohortVas = await readVerifiedJson('cohort/cluster_vas.json');
  const qfvByRegion = new Map([['volml', qfv.vascular.logml], ['logvol', qfv.vascular.logml]]);
  qfv.vascular.labels.forEach((lbl, idx) => qfvByRegion.set(lbl, qfv.vascular.values[idx]));
  const projection = projectSubjectOntoCohort({ qfvByRegion, refData: cohortVas, kNeighbors: cohortK });
  const cohortSummary = summarizeNeighborPhenotypes(projection.neighbors);
  const cohortCsv = cohortSummaryCsv(cohortSummary);

  const reportResult = buildRadiologicalReportText({
    subjectId,
    modality: 'DWI',
    volumes,
    icvMl,
    interpretation,
    hydrocephalus,
    mismatch: null,
    spaceLabel,
    nativeVolumeMl,
    adcInfo,
  });

  const elapsedSeconds = Number(((performance.now() - started) / 1000).toFixed(2));
  const summary = {
    space: spaceLabel,
    ...(adcMeta ?? {}),
    lesion_mni_ml: Number(volumes.totalMl.toFixed(3)),
    lesion_native_ml: nativeVolumeMl != null ? Number(nativeVolumeMl.toFixed(3)) : null,
    icv_ml: icvMl != null ? Number(icvMl.toFixed(1)) : null,
    affected_vascular: interpretation.vascular.filter((r) => r.predict === 'AFFECTED').map((r) => r.region),
    affected_aspects: interpretation.aspects.filter((r) => r.predict === 'AFFECTED').map((r) => r.region),
    shap_atlases: Object.keys(shap).length,
    notices: [OPENADS_LIMITATION_NOTICE],
    elapsed_seconds: elapsedSeconds,
  };

  const mniMaskName = `${subjectId}_stroke-mask_space-MNI152.nii.gz`;
  const reportTxtName = `${subjectId}_radiological_report.txt`;
  const qfvVasName = `${subjectId}_VASCULAR_QFV.csv`;
  const cohortCsvName = `${subjectId}_cohort_summary.csv`;
  const qcName = 'qc-report.json';

  const entries = [
    { name: mniMaskName, data: await toUint8MaskBytes(reportLesionVol) },
    { name: reportTxtName, data: Buffer.from(reportResult.text, 'utf8') },
    { name: qfvVasName, data: Buffer.from(buildQfvCsv(subjectId, qfv.vascular), 'utf8') },
    { name: `${subjectId}_LOBE_QFV.csv`, data: Buffer.from(buildQfvCsv(subjectId, qfv.lobe), 'utf8') },
    { name: `${subjectId}_ASPECTS_QFV.csv`, data: Buffer.from(buildQfvCsv(subjectId, qfv.aspects), 'utf8') },
    { name: `${subjectId}_VASCULAR_lesionload.csv`, data: Buffer.from(buildLesionLoadCsv(atlasStats.vascular), 'utf8') },
    { name: cohortCsvName, data: Buffer.from(cohortCsv, 'utf8') },
    { name: qcName, data: Buffer.from(`${JSON.stringify(summary, null, 2)}\n`, 'utf8') },
  ];

  const artifacts = [];
  if (nativeStrokeGz) {
    const nativeMaskName = `${subjectId}_stroke-mask.nii.gz`;
    entries.push({ name: nativeMaskName, data: nativeStrokeGz });
    artifacts.push({ role: 'stroke_native', path: join(destDir, nativeMaskName), mediaType: 'application/gzip' });
  }
  if (nativeBrainMaskGz) {
    const nativeBrainName = `${subjectId}_DWIbrain-mask.nii.gz`;
    entries.push({ name: nativeBrainName, data: nativeBrainMaskGz });
    artifacts.push({ role: 'brain_mask', path: join(destDir, nativeBrainName), mediaType: 'application/gzip' });
  }
  await outputClaim.publish(entries);

  artifacts.push(
    { role: 'lesion_mask', path: join(destDir, mniMaskName), mediaType: 'application/gzip' },
    { role: 'radiological_report', path: join(destDir, reportTxtName), mediaType: 'text/plain' },
    { role: 'qfv_vascular', path: join(destDir, qfvVasName), mediaType: 'text/csv' },
    { role: 'cohort_summary', path: join(destDir, cohortCsvName), mediaType: 'text/csv' },
    { role: 'qc-report', path: join(destDir, qcName), mediaType: 'application/json' },
  );

  if (reportPath) {
    const resolvedReport = resolve(reportPath);
    await mkdir(dirname(resolvedReport), { recursive: true });
    const report = {
      schemaVersion: 1,
      app: 'openads',
      operation: 'analyze',
      parameters: {
        runSyn,
        runShap,
        threshold,
        cohortK,
        threads: numThreads,
        ...(bValue != null ? { bValue } : {}),
        ...(b0Value != null ? { b0Value } : {}),
      },
      summary,
      artifacts,
    };
    await writeFile(resolvedReport, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  return { outputDir: destDir, summary, artifacts };
  } finally {
    await outputClaim.release();
  }
}
