// SPDX-License-Identifier: Apache-2.0
// The greedy registration backend of the SyN-SDC pipeline (pipeline.js, registration: 'greedy'):
// greedy-rs (@neurodesk/greedy) in place of antsRegistration and antsApplyTransforms, and a
// JavaScript Laplacian in place of ImageMath. The steps and their inputs are the ANTs backend's;
// what differs is the tool:
//
//   - the affines are a rigid then an affine greedy NMI registration (ANTs: Mattes), started, as
//     ANTs' --initial-moving-transform [fixed,moving,1], from the intensity centres of mass;
//   - SyN is one multichannel greedy NMI stationary-velocity registration with the same channels and
//     weights (0.9 image, 0.1 Laplacian), ANTs' --restrict-deformation weights and the T1w mask
//     (ANTs' first stage), using greedy's default SVF smoothing sigmas rather than ANTs' SyN
//     parameters. ANTs' 10-iteration second stage, masked by the prior, has no counterpart, so
//     pipeline.js skips the prior and its T1w-to-MNI affine with this backend;
//   - MultiLabel resampling of the binary masks is nearest neighbour, BSpline is cubic;
//   - the Laplacian is a sampled Gaussian second derivative (ITK's is recursive), so the two
//     differ slightly near edges.
//
// runtime.greedy(method, args, { signal }) runs one method of @neurodesk/greedy's worker
// (src/worker.js: 'multichannelAffine', 'multichannelSvf', 'resliceAffine', 'resliceChain') on
// its single-threaded build, so a browser and Node give the same bytes.
import { gunzip, isGzip } from '@neurodesk/greedy';
import { readMatTransform } from '@neurodesk/hmc-registration/mat';
import { voxelSizes } from './grid.js';
import { readImage, writeLike } from './nifti.js';

/**
 * The greedy registrations' settings (metric, iterations per pyramid level 4x, 2x, 1x). As in
 * sdcflows' affine.json, the rigid stage starts at 4x and the affine stage at 2x: at 4x a 12-DOF
 * NMI affine of an EPI has too few voxels and can run away.
 */
export const GREEDY_SETTINGS = Object.freeze({
  affineMetric: 'NMI',
  rigidIterations: '100x50x10',
  affineIterations: '0x100x50',
  // NMI, like ANTs' Mattes, whatever the contrast: the b0 is dark where the T1w is bright, and
  // greedy's NCC then drives the field far past the distortion.
  synMetric: 'NMI',
  synIterations: '100x70x40',
});

/** The ImageMath Laplacian's sigma in millimetres (sdcflows: Laplacian in.nii 1.5 1). */
export const LAPLACIAN_SIGMA_MM = 1.5;

const IDENTITY = '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n';
const LPS = [-1, -1, 1];
const INTERPOLATION = { Linear: 'linear', MultiLabel: 'nearest', BSpline: 'bspline 3' };

/**
 * Makes greedy-rs decode the same affine that readImage (@neurodesk/webapp-components/file-io)
 * uses: when a header carries both a coded qform and an orthonormal coded sform that disagree,
 * ITK/greedy prefers the qform while readImage (and pipeline.js) uses the sform. Zeroing
 * qform_code and syncing pixdim[1..3] to the sform column norms on the uncompressed copy keeps
 * initialization, registration, resampling and field conversion in one coordinate frame.
 */
export function alignHeaderToSform(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 348) return bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = view.getInt32(0, true) === 348 ? true : view.getInt32(0, false) === 348 ? false : null;
  if (little === null) return bytes;
  const qformCode = view.getInt16(252, little);
  const sformCode = view.getInt16(254, little);
  if (!(sformCode > 0)) return bytes;
  const s = [0, 1, 2].map((r) => [0, 1, 2].map((c) => view.getFloat32(280 + 16 * r + 4 * c, little)));
  const sizes = [0, 1, 2].map((c) => Math.hypot(s[0][c], s[1][c], s[2][c]));
  if (sizes.some((n) => !Number.isFinite(n) || n <= 0)) return bytes;
  const u = [0, 1, 2].map((r) => [0, 1, 2].map((c) => s[r][c] / sizes[c]));
  // Match exes/greedy/core/src/nifti.rs's 1e-4 orthonormality check before dropping qform.
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const dot = u[i][0] * u[j][0] + u[i][1] * u[j][1] + u[i][2] * u[j][2];
      if (Math.abs(dot - (i === j ? 1 : 0)) > 1e-4) return bytes;
    }
  }
  const spacingDiffers = [0, 1, 2].some((c) => Math.abs(Math.abs(view.getFloat32(80 + 4 * c, little)) - sizes[c]) > 1e-6);
  if (!(qformCode > 0) && !spacingDiffers) return bytes;
  const out = bytes.slice();
  const outView = new DataView(out.buffer);
  outView.setInt16(252, 0, little);
  for (let c = 0; c < 3; c++) outView.setFloat32(80 + 4 * c, sizes[c], little);
  return out;
}

/** greedy's WebAssembly reads uncompressed NIfTI only, in the sform frame readImage uses. */
const plain = async (bytes) => alignHeaderToSform(bytes instanceof Uint8Array && isGzip(bytes) ? new Uint8Array(await gunzip(bytes)) : bytes);

/** `args` with every image (fixed, moving, masks, channels' images) uncompressed. */
async function uncompressed(args) {
  const out = { ...args };
  for (const key of ['fixed', 'moving', 'fixedMask', 'movingMask']) if (out[key]) out[key] = await plain(out[key]);
  if (out.channels) out.channels = await Promise.all(out.channels.map(async (c) => ({ ...c, fixed: await plain(c.fixed), moving: await plain(c.moving) })));
  return out;
}

const matrixText = (rows) => rows.map((row) => `${row.join(' ')}\n`).join('');

/**
 * An ITK affine .mat (AffineTransform_double_3_3 or MatrixOffsetTransformBase_double_3_3) as greedy's
 * matrix text: the same point map (fixed to moving), in RAS rather than LPS.
 */
export function matToGreedyMatrix(bytes) {
  const { transform, parameters, fixed } = readMatTransform(bytes);
  if (!/^(AffineTransform|MatrixOffsetTransformBase)_(double|float)_3_3$/.test(transform) || parameters.length !== 12) {
    throw new Error(`${transform} is not a 3D affine transform.`);
  }
  const centre = fixed.length === 3 ? fixed : [0, 0, 0];
  const rows = [0, 1, 2].map((r) => {
    const matrix = parameters.slice(3 * r, 3 * r + 3);
    // ITK: y = A (x - c) + t + c, so the offset is t + c - A c.
    const offset = parameters[9 + r] + centre[r] - matrix.reduce((sum, a, c) => sum + a * centre[c], 0);
    return [...matrix.map((a, c) => LPS[r] * a * LPS[c]), LPS[r] * offset];
  });
  return matrixText([...rows, [0, 0, 0, 1]]);
}

/** The intensity-weighted centre of mass of an image in RAS millimetres. */
export function centreOfMass({ data, dims, affine }) {
  const sum = [0, 0, 0];
  let total = 0;
  const voxels = dims[0] * dims[1] * dims[2];
  for (let i = 0; i < voxels; i++) {
    const w = data[i];
    if (!(w > 0)) continue;
    const v = [i % dims[0], Math.floor(i / dims[0]) % dims[1], Math.floor(i / (dims[0] * dims[1]))];
    for (let r = 0; r < 3; r++) sum[r] += w * (affine[r][0] * v[0] + affine[r][1] * v[1] + affine[r][2] * v[2] + affine[r][3]);
    total += w;
  }
  if (!(total > 0)) throw new Error('An image to register has no positive voxel.');
  return sum.map((s) => s / total);
}

/** ANTs' --initial-moving-transform [fixed,moving,1] as greedy's matrix: the translation between the centres of mass. */
export async function centreOfMassMatrix(fixed, moving) {
  const f = centreOfMass(await readImage(fixed, Float64Array));
  const m = centreOfMass(await readImage(moving, Float64Array));
  return matrixText([0, 1, 2].map((r) => [...[0, 1, 2].map((c) => (c === r ? 1 : 0)), m[r] - f[r]]).concat([[0, 0, 0, 1]]));
}

/** A sampled 1D Gaussian derivative kernel (order 0 or 2) with its moments corrected on the grid. */
function gaussianKernel(sigmaVoxels, order) {
  const radius = Math.max(1, Math.ceil(4 * sigmaVoxels));
  const kernel = new Float64Array(2 * radius + 1);
  const s2 = sigmaVoxels * sigmaVoxels;
  for (let k = -radius; k <= radius; k++) {
    const g = Math.exp(-(k * k) / (2 * s2));
    kernel[k + radius] = order === 0 ? g : g * (k * k - s2);
  }
  if (order === 0) {
    const sum = kernel.reduce((a, b) => a + b, 0);
    return kernel.map((v) => v / sum);
  }
  // A second derivative has zeroth moment 0 and second moment 2 (it maps x² to 2).
  const mean = kernel.reduce((a, b) => a + b, 0) / kernel.length;
  const centred = kernel.map((v) => v - mean);
  const second = centred.reduce((sum, v, i) => sum + v * (i - radius) ** 2, 0);
  return centred.map((v) => (2 * v) / second);
}

/** Convolves `values` along `axis` with `kernel`, repeating the edge voxels. */
function convolveAxis(values, dims, axis, kernel) {
  const out = new Float64Array(values.length);
  const radius = (kernel.length - 1) / 2;
  const stride = [1, dims[0], dims[0] * dims[1]][axis];
  const n = dims[axis];
  const lines = values.length / n;
  const line = new Float64Array(n);
  for (let l = 0; l < lines; l++) {
    // The start of line l: every index whose `axis` coordinate is 0.
    const below = l % stride;
    const start = below + Math.floor(l / stride) * stride * n;
    for (let i = 0; i < n; i++) line[i] = values[start + i * stride];
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) sum += kernel[k + radius] * line[Math.min(n - 1, Math.max(0, i + k))];
      out[start + i * stride] = sum;
    }
  }
  return out;
}

/** The Laplacian (per mm²) of `values` smoothed by a Gaussian of `sigma` mm, on the grid of `affine`. */
export function gaussianLaplacian(values, dims, affine, sigma = LAPLACIAN_SIGMA_MM) {
  const sizes = voxelSizes(affine);
  const sigmas = sizes.map((size) => sigma / size);
  const smooth = sigmas.map((s) => gaussianKernel(s, 0));
  const second = sigmas.map((s) => gaussianKernel(s, 2));
  const voxels = dims[0] * dims[1] * dims[2];
  const laplacian = new Float64Array(voxels);
  for (let axis = 0; axis < 3; axis++) {
    let out = values.subarray(0, voxels);
    for (let a = 0; a < 3; a++) out = convolveAxis(out, dims, a, a === axis ? second[a] : smooth[a]);
    // The kernel's derivative is per voxel²; per mm² divides by the spacing squared.
    for (let i = 0; i < voxels; i++) laplacian[i] += out[i] / (sizes[axis] * sizes[axis]);
  }
  return laplacian;
}

/**
 * ImageMath 3 out Laplacian in sigma 1: the Laplacian of the image smoothed by a Gaussian of
 * `sigma` mm, rescaled to [0, 1]. Returns the float32 NIfTI.
 */
export async function laplacianImage(bytes, sigma = LAPLACIAN_SIGMA_MM) {
  const image = await readImage(bytes, Float64Array);
  const laplacian = gaussianLaplacian(image.data, image.dims, image.affine, sigma);
  let min = Infinity;
  let max = -Infinity;
  for (const v of laplacian) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const range = max - min;
  return writeLike(image, Float32Array.from(laplacian, (v) => (range > 0 ? (v - min) / range : 0)), image.dims);
}

/**
 * The backend pipeline.js drives: the same calls as its ANTs backend.
 * @param {(method: string, args: object, options: { signal?: AbortSignal }) => Promise<any>} call runtime.greedy
 */
export function greedyBackend(call, { signal } = {}) {
  if (typeof call !== 'function') throw new Error('The greedy backend needs runtime.greedy.');
  const run = async (method, args) => call(method, await uncompressed(args), { signal });
  return {
    name: 'greedy',
    usesPrior: false,
    /** The prior's ITK .mat in this backend's form. */
    fromItk: (bytes) => matToGreedyMatrix(bytes),
    /** A rigid then an affine NMI registration; fixed mask in both stages and moving mask in the affine stage, as in ANTs. */
    async affine({ fixed, moving, fixedMask = null, movingMask = null }) {
      const initial = await centreOfMassMatrix(fixed, moving);
      const channels = [{ weight: 1, fixed, moving }];
      const rigid = await run('multichannelAffine', { channels, dof: 6, fixedMask, metric: GREEDY_SETTINGS.affineMetric, iterations: GREEDY_SETTINGS.rigidIterations, initial });
      return run('multichannelAffine', { channels, dof: 12, fixedMask, movingMask, metric: GREEDY_SETTINGS.affineMetric, iterations: GREEDY_SETTINGS.affineIterations, initial: rigid });
    },
    /**
     * Resamples `input` onto `reference` (each [name, bytes]; the names are the ANTs backend's) through
     * `transforms`, listed as for antsApplyTransforms: greedy's -r chain composes them in the same
     * order (test/syn-greedy.test.js checks it against antsApplyTransforms).
     */
    async resample({ input: [, moving], reference: [, fixed], interpolation, transforms }) {
      const mode = INTERPOLATION[interpolation];
      if (!mode) throw new Error(`No greedy interpolation for ${interpolation}.`);
      if (!transforms.length) return run('resliceAffine', { fixed, moving, matrix: IDENTITY, interpolation: mode });
      const chain = transforms.map(({ value, invert }) => ({ affine: value, invert }));
      return run('resliceChain', { fixed, moving, transforms: chain, interpolation: mode });
    },
    laplacian: (bytes) => laplacianImage(bytes),
    /** The SyN step: the forward warp (LPS displacement on the fixed grid) and a description. */
    async syn({ anatRef, epiClip, anatLap, epiLap, anatMask, restrict }) {
      const { warp } = await run('multichannelSvf', {
        channels: [
          { weight: 0.9, fixed: anatRef, moving: epiClip },
          { weight: 0.1, fixed: anatLap, moving: epiLap },
        ],
        fixedMask: anatMask,
        // The identity resamples the EPI channels onto the SyN grid, as ANTs does.
        matrix: IDENTITY,
        metric: GREEDY_SETTINGS.synMetric,
        iterations: GREEDY_SETTINGS.synIterations,
        warpPrecision: 0,
        restrictDeformation: restrict,
      });
      const description = `greedy -sv -m ${GREEDY_SETTINGS.synMetric} -n ${GREEDY_SETTINGS.synIterations} -w 0.9 -i anat_ref epi_clip -w 0.1 -i anat_lap epi_lap -gm anat_mask -restrict-deformation ${restrict.join('x')} -wp 0`;
      return { warp, description };
    },
  };
}
