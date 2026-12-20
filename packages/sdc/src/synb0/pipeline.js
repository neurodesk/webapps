// SPDX-License-Identifier: Apache-2.0
// Synb0-DisCo (v3.1, MIT, Schilling et al. 2019, 2020) for one DWI series without a reverse
// phase-encoding b0, for the web app and the command line alike: a synthetic undistorted b0 from
// the T1w and the mean b0, then the field between the two with the clean-room B-spline PE-polar
// solver and the unwarped series. Neurodesk's tools replace the container's:
//
//   Synb0-DisCo                                 this port
//   mri_nu_correct (N3) + mri_normalize         N4 weighted by the brain mask, white matter to 110, uint8
//   bet (for epi_reg)                           MindGrab
//   epi_reg (BBR) b0 -> T1                      greedy rigid, NMI, against the T1 brain
//   ANTs affine T1 -> MNI 2009c 1 mm            greedy affine, NMI, T1 brain -> MNI brain
//   antsApplyTransforms BSpline                 greedy reslice, cubic B-spline
//   PyTorch U-Net, 5 folds, mean                the same weights in ONNX, 5 folds, mean
//   fslmaths -s 1.15                            a Gaussian of 1.15 mm
//   topup (synb0.cnf), synthetic b0 readout 0   dwi-pepolar, the synb0 schedule, lambda 3000
//
// docs/architecture/dwi-synb0-disco.md records how each choice was made and how the result
// compares with Synb0-DisCo and with topup on real reverse-PE pairs. The hosts inject their
// runtimes, as the SyN-SDC pipeline's do:
//
//   runtime.mindgrab(bytes, { signal })                   a MindGrab brain mask of the T1w
//   runtime.n4T1(image, weight, { signal })               N4 with its default settings, weighted by the mask
//   runtime.greedy(method, args, { signal })              one @neurodesk/greedy worker call
//   runtime.infer({ name, model, input, shape }, { signal })   one ONNX fold: Float32Array output
//   runtime.pepolar({ image, acqparams, options }, { signal, onLog })   @neurodesk/pepolar's runPepolar
//   runtime.gzip(bytes)
import { acqparamsText } from '@neurodesk/pepolar';
import { gunzip, isGzip } from '@neurodesk/greedy';
import { parseBval } from '@neurodesk/webapp-components/file-io/gradients';
import { meanVolumes } from '@neurodesk/webapp-components/volume/mean';
import { derivativeSidecar, sidecarText } from '@neurodesk/webapp-components/file-io/bids-derivatives';
import { acquisition } from '../syn/acquisition.js';
import { alignHeaderToSform } from '../syn/greedy.js';
import { flipVolume, positiveCosines, voxelSizes } from '../syn/grid.js';
import { readImage, writeLike } from '../syn/nifti.js';
import { outputNames as synOutputNames } from '../syn/outputs.js';
import { unwarpSeries } from '../syn/unwarp.js';
import { ATLAS_DIMS, dice, gaussianSmooth, networkInput, networkOutput, normalizeT1 } from './numerics.js';

export { DIRECTIONS, acquisition } from '../syn/acquisition.js';

/** A volume with b below this (s/mm²) is a b0, as in the other DWI methods. */
export const B0_THRESHOLD = 50;

/**
 * The pinned files (models/sdc-synb0.manifest.json): the five folds of Synb0-DisCo's network in
 * ONNX and three of the MNI 2009c images Synb0-DisCo bundles. The "_mask" images are the
 * template's brain, not binary masks.
 */
export const SYNB0_FILES = Object.freeze({
  folds: Object.freeze(['fold1.onnx', 'fold2.onnx', 'fold3.onnx', 'fold4.onnx', 'fold5.onnx']),
  /** The registration target of the T1w brain (Synb0-DisCo's --stripped atlas). */
  templateBrain: 'mni_icbm152_t1_tal_nlin_asym_09c_mask.nii.gz',
  /** The network's 2.5 mm grid. */
  grid: 'mni_icbm152_t1_tal_nlin_asym_09c_2_5.nii.gz',
  /** The template's brain on that grid, for the registration check. */
  gridBrain: 'mni_icbm152_t1_tal_nlin_asym_09c_mask_2_5.nii.gz',
});

/** The settings chosen on 30 ADNI sessions and frozen before the held-out evaluation. */
export const SYNB0_SETTINGS = Object.freeze({
  b0Metric: 'NMI',
  mniMetric: 'NMI',
  iterations: '100x50x10',
  interpolation: 'bspline 3',
  sigma: 1.15,
  pepolar: Object.freeze({ schedule: 'synb0', lambda: 3000 }),
});

/**
 * The registration check: the Dice overlap of the T1w brain mask carried to the 2.5 mm grid with
 * the template's brain. It was 0.889 or more on 99 ADNI sessions and 0.89-0.91 on six OpenNeuro
 * subjects; the T1-to-MNI affines that failed (whole-head MP2RAGE) gave 0.73-0.81.
 */
export const REGISTRATION_DICE_WARNING = 0.85;

export const DESCRIPTION = 'Susceptibility distortion correction: Synb0-DisCo synthetic undistorted b0 (Neurodesk port) and clean-room B-spline PE-polar field, one cubic resampling with the Jacobian factor; b0 volumes kept';

/** The error a cancelled run rejects with when the signal gives no reason. */
export function cancelled() {
  return new DOMException('Synb0-DisCo cancelled.', 'AbortError');
}

/** The derivative names: SyN-SDC's, plus the synthetic b0. */
export function outputNames(fileName) {
  const names = synOutputNames(fileName);
  const source = names.field.replace(/_desc-preproc_fieldmap\.nii\.gz$/, '');
  return { ...names, synthetic: `${source}_desc-synb0_dwiref.nii.gz` };
}

/** greedy's WebAssembly reads uncompressed NIfTI only, in the sform frame readImage uses. */
const plain = async (bytes) => alignHeaderToSform(isGzip(bytes) ? new Uint8Array(await gunzip(bytes)) : bytes);

const masked = (image, mask) => Float32Array.from(image.data, (value, i) => (mask[i] ? value : 0));

function sameGrid(a, b, what) {
  const close = a.affine.every((row, i) => row.every((value, j) => Math.abs(value - b.affine[i][j]) < 1e-4));
  if (a.dims.some((n, i) => n !== b.dims[i]) || !close) throw new Error(`${what} is not on the grid of its image.`);
}

/**
 * Estimates the susceptibility field of one DWI series with Synb0-DisCo and unwarps the series.
 *
 * @param {object} options
 * @param {Uint8Array} options.dwi the 4D NIfTI (gzipped or not)
 * @param {string} options.bval the bval text
 * @param {string} options.bvec the bvec text, passed through unchanged
 * @param {object | null} [options.sidecar] the DWI JSON sidecar
 * @param {string} options.fileName the DWI file name, for the output names
 * @param {Uint8Array} options.t1w the T1w NIfTI (whole head)
 * @param {Uint8Array | null} [options.t1wMask] a brain mask on the T1w grid (else MindGrab's)
 * @param {string} [options.phaseEncodingDirection] overrides the sidecar's
 * @param {number} [options.totalReadoutTime] overrides the sidecar's, in seconds
 * @param {Record<string, Uint8Array>} options.assets the SYNB0_FILES, by file name
 * @param {object} options.runtime see the header of this module
 * @param {AbortSignal} [options.signal]
 * @param {(event: { stage: string, done?: number, total?: number, line?: string }) => void} [options.onProgress]
 */
export async function correctSynb0({
  dwi,
  bval,
  bvec,
  sidecar = null,
  fileName,
  t1w,
  t1wMask = null,
  phaseEncodingDirection,
  totalReadoutTime,
  assets,
  runtime,
  signal,
  onProgress,
}) {
  signal?.throwIfAborted();
  if (!t1w) throw new Error('Synb0-DisCo needs a T1-weighted image of the same session; none was given.');
  const needed = [...SYNB0_FILES.folds, SYNB0_FILES.templateBrain, SYNB0_FILES.grid, SYNB0_FILES.gridBrain];
  for (const name of needed) if (!assets?.[name]) throw new Error(`The Synb0-DisCo file ${name} is missing.`);
  for (const tool of ['n4T1', 'greedy', 'infer', 'pepolar', 'gzip']) {
    if (typeof runtime?.[tool] !== 'function') throw new Error(`The Synb0-DisCo runtime has no ${tool}.`);
  }
  const progress = (stage, extra = {}) => {
    signal?.throwIfAborted();
    onProgress?.({ stage, ...extra });
  };
  const greedy = (method, args) => runtime.greedy(method, args, { signal });

  progress('reference');
  const series = await readImage(dwi);
  const { dims, frames } = series;
  const voxels = dims[0] * dims[1] * dims[2];
  const acq = acquisition(sidecar, dims, { phaseEncodingDirection, totalReadoutTime });
  const bvals = parseBval(bval);
  if (bvals.length !== frames) throw new Error(`The image has ${frames} volumes but the bval file lists ${bvals.length}.`);
  const b0 = bvals.flatMap((b, v) => (b < B0_THRESHOLD ? [v] : []));
  if (!b0.length) throw new Error(`The bval file lists no b0 volume (b < ${B0_THRESHOLD} s/mm²).`);
  const mean = Float32Array.from(meanVolumes(series.data, voxels, b0));
  const meanBytes = writeLike(series, mean, dims);

  // The T1w, its brain mask (uploaded or MindGrab's) and the mri_normalize stand-in.
  progress('mask');
  const anat = await readImage(t1w, Float64Array);
  if (anat.frames !== 1) throw new Error('The T1w must be a single 3D volume.');
  const maskBytes = t1wMask ?? new Uint8Array(await runtime.mindgrab(t1w, { signal }));
  const maskImage = await readImage(maskBytes);
  sameGrid(maskImage, anat, 'The T1w brain mask');
  const mask = Uint8Array.from(maskImage.data, (value) => (value > 0.5 ? 1 : 0));
  if (!mask.some(Boolean)) throw new Error('The T1w brain mask is empty.');
  const maskNifti = writeLike(anat, mask, anat.dims);

  progress('n4');
  const n4 = await readImage(await runtime.n4T1(writeLike(anat, Float32Array.from(anat.data), anat.dims), maskNifti, { signal }), Float64Array);
  progress('normalize');
  const norm = normalizeT1(n4.data, mask);
  const t1Norm = writeLike(anat, norm.data, anat.dims);

  // epi_reg's role (b0 to T1 brain, rigid) and the T1-to-MNI affine (brain to brain).
  progress('register');
  const t1NormBrain = writeLike(anat, masked({ data: norm.data }, mask), anat.dims);
  const b0ToT1 = await greedy('multichannelAffine', {
    channels: [{ weight: 1, fixed: t1NormBrain, moving: meanBytes }],
    dof: 6,
    metric: SYNB0_SETTINGS.b0Metric,
    iterations: SYNB0_SETTINGS.iterations,
    imageCenters: true,
  });
  const templateBrain = await plain(assets[SYNB0_FILES.templateBrain]);
  const t1ToMni = await greedy('multichannelAffine', {
    channels: [{ weight: 1, fixed: templateBrain, moving: writeLike(anat, masked(anat, mask), anat.dims) }],
    dof: 12,
    metric: SYNB0_SETTINGS.mniMetric,
    iterations: SYNB0_SETTINGS.iterations,
    imageCenters: true,
  });

  // Both network inputs on the 2.5 mm grid, and the registration check.
  progress('resample');
  const grid = await plain(assets[SYNB0_FILES.grid]);
  const toGrid = (moving, transforms, interpolation = SYNB0_SETTINGS.interpolation) =>
    greedy('resliceChain', { fixed: grid, moving, transforms, interpolation }).then((bytes) => readImage(bytes, Float64Array));
  const t1Grid = await toGrid(t1Norm, [{ affine: t1ToMni }]);
  const b0Grid = await toGrid(meanBytes, [{ affine: t1ToMni }, { affine: b0ToT1 }]);
  const maskGrid = await toGrid(maskNifti, [{ affine: t1ToMni }], 'nearest');
  const gridBrain = await readImage(assets[SYNB0_FILES.gridBrain]);
  const registrationDice = dice(maskGrid.data, gridBrain.data);
  if (t1Grid.dims.some((n, a) => n !== ATLAS_DIMS[a])) throw new Error('The 2.5 mm grid file is not the 77 x 91 x 77 atlas grid.');

  // The network: each fold in turn, then their mean.
  const { input, shape, b0Scale } = networkInput(b0Grid.data, t1Grid.data);
  const sum = new Float64Array(b0Grid.data.length);
  for (const [k, name] of SYNB0_FILES.folds.entries()) {
    progress('network', { done: k, total: SYNB0_FILES.folds.length });
    const output = await runtime.infer({ name, model: assets[name], input, shape }, { signal });
    const fold = networkOutput(output, b0Scale);
    for (let i = 0; i < sum.length; i++) sum[i] += fold[i];
  }
  const synthGrid = Float32Array.from(sum, (value) => value / SYNB0_FILES.folds.length);

  // Back to the b0 grid through both inverses; the distorted b0 smoothed as fslmaths -s 1.15.
  progress('back');
  const synthGridBytes = writeLike(t1Grid, synthGrid, ATLAS_DIMS);
  const back = await readImage(await greedy('resliceChain', {
    fixed: meanBytes,
    moving: synthGridBytes,
    transforms: [{ affine: b0ToT1, invert: true }, { affine: t1ToMni, invert: true }],
    interpolation: SYNB0_SETTINGS.interpolation,
  }));
  const synthetic = Float32Array.from(back.data, (value) => (Number.isFinite(value) ? value : 0));
  const smooth = gaussianSmooth(mean, dims, voxelSizes(series.affine), SYNB0_SETTINGS.sigma);

  // topup's role: the smoothed b0 against the synthetic one, an undistorted target (readout 0).
  progress('field', { done: 0, total: 1 });
  const pair = new Float32Array(2 * voxels);
  pair.set(smooth, 0);
  pair.set(synthetic, voxels);
  const acqparams = acqparamsText([
    { direction: acq.phaseEncodingDirection, readout: acq.totalReadoutTime, volumes: 1 },
    { direction: acq.phaseEncodingDirection, readout: 0, volumes: 1 },
  ]);
  const solved = await runtime.pepolar(
    { image: writeLike(series, pair, [...dims, 2]), acqparams, options: SYNB0_SETTINGS.pepolar },
    { signal, onLog: (line) => onProgress?.({ stage: 'field', line }) },
  );
  const field = (await readImage(solved.field)).data;
  if (field.length !== voxels) throw new Error('pepolar returned a field off the DWI grid.');

  // The series unwarped once, as the SyN-SDC method does (sdcflows' convention, which is topup's).
  progress('unwarp');
  const positive = positiveCosines(dims, series.affine);
  const corrected = await unwarpSeries({
    data: series.data,
    dims,
    frames,
    affine: series.affine,
    field: flipVolume(field, dims, positive.flips),
    phaseEncodingDirection: acq.phaseEncodingDirection,
    totalReadoutTime: acq.totalReadoutTime,
    signal,
    onVolume: (volume) => onProgress?.({ stage: 'unwarp', done: volume + 1, total: frames }),
  });

  progress('write');
  const names = outputNames(fileName);
  const warning = registrationDice < REGISTRATION_DICE_WARNING
    ? `The T1w brain overlaps the template's brain by a Dice of ${registrationDice.toFixed(2)} after the MNI registration (below ${REGISTRATION_DICE_WARNING}): the registration may have failed, and the field with it. Check the synthetic b0.`
    : null;
  const provenance = {
    Method: 'Synb0-DisCo v3.1 synthetic undistorted b0 (5 folds, mean) with Neurodesk tools, and the clean-room B-spline PE-polar field (dwi-pepolar)',
    PhaseEncodingDirection: acq.phaseEncodingDirection,
    TotalReadoutTime: acq.totalReadoutTime,
    TotalReadoutTimeSource: acq.source.totalReadoutTime,
    PhaseEncodingDirectionSource: acq.source.phaseEncodingDirection,
    T1wMask: t1wMask ? 'uploaded' : 'MindGrab (mindgrab) of the T1w',
    T1wNormalization: `N4 weighted by the brain mask, white matter (${norm.peak.toFixed(1)}) scaled to 110, uint8`,
    Registration: `greedy-rs single-threaded WebAssembly: b0 to T1w brain rigid (${SYNB0_SETTINGS.b0Metric}), T1w brain to MNI 2009c brain affine (${SYNB0_SETTINGS.mniMetric}), cubic B-spline resampling`,
    RegistrationDice: Number(registrationDice.toFixed(4)),
    Network: 'Synb0-DisCo v3.1 U-Net, 5 folds in ONNX (fp32), mean',
    Smoothing: `Gaussian, sigma ${SYNB0_SETTINGS.sigma} mm, on the distorted b0`,
    FieldEstimation: `dwi-pepolar, schedule ${SYNB0_SETTINGS.pepolar.schedule}, lambda ${SYNB0_SETTINGS.pepolar.lambda}; the synthetic b0 has readout 0`,
    Resampling: 'SciPy-equivalent cubic spline along the phase-encoding axis with the Jacobian factor, float32',
    ...(warning ? { Warning: warning } : {}),
  };
  const encoder = new TextEncoder();
  const gzip = async (bytes) => new Uint8Array(await runtime.gzip(bytes));
  const dwiSidecar = {
    ...derivativeSidecar(sidecar, DESCRIPTION),
    PhaseEncodingDirection: acq.phaseEncodingDirection,
    TotalReadoutTime: acq.totalReadoutTime,
    SusceptibilityDistortionCorrection: provenance,
  };
  const fieldSidecar = {
    Units: 'Hz',
    Description: 'Susceptibility field in Hz on the DWI grid, estimated with Synb0-DisCo and B-spline PE-polar',
    RawSources: [String(fileName).replace(/^.*\//, '')],
    PhaseEncodingDirection: acq.phaseEncodingDirection,
    TotalReadoutTime: acq.totalReadoutTime,
  };
  const files = {
    [names.image]: await gzip(writeLike(series, corrected, [...dims, frames])),
    [names.bval]: encoder.encode(bval),
    [names.bvec]: encoder.encode(bvec),
    [names.sidecar]: encoder.encode(sidecarText(dwiSidecar)),
    [names.field]: await gzip(writeLike(series, field, dims)),
    [names.fieldSidecar]: encoder.encode(sidecarText(fieldSidecar)),
    [names.synthetic]: await gzip(writeLike(series, synthetic, dims)),
  };
  signal?.throwIfAborted();
  return {
    files,
    names,
    field,
    provenance,
    qc: { registrationDice, warning, whiteMatterPeak: norm.peak, b0Scale },
    intermediate: { meanB0: meanBytes, t1wMask: maskNifti, t1Norm, b0ToT1, t1ToMni, synthetic, smooth, movpar: solved.movpar },
  };
}
