// Separable 3D normalized-convolution masked Gaussian smoothing.
// Matches scipy.ndimage.gaussian_filter(..., mode="constant", cval=0.0, radius=ceil(4*sigma))
// to <= 1e-12 while preventing background zeros or out-of-domain voxels from biasing edges.

const FWHM_TO_SIGMA = 1 / (2 * Math.sqrt(2 * Math.LN2));

function buildGaussianKernel1D(sigmaVox, axisLen) {
  if (!(sigmaVox > 0) || axisLen <= 1) return { kernel: Float64Array.from([1]), radius: 0 };
  const radius = Math.min(Math.ceil(4 * sigmaVox), axisLen - 1);
  const len = 2 * radius + 1;
  const kernel = new Float64Array(len);
  const inv2Sig2 = 1 / (2 * sigmaVox * sigmaVox);
  // Peak-normalize (k[0] = 1) so every valid voxel contributes weight >= 1 to the
  // normalized-convolution denominator regardless of tiny voxel spacing or small grids.
  for (let k = -radius; k <= radius; k += 1) {
    kernel[k + radius] = Math.exp(-k * k * inv2Sig2);
  }
  return { kernel, radius };
}

function convolve3dConstantZero(src, nx, ny, nz, sigmas) {
  const total = nx * ny * nz;
  let cur = Float64Array.from(src);
  let next = new Float64Array(total);
  const plane = nx * ny;

  // Axis X
  if (nx > 1 && sigmas[0] > 0) {
    const { kernel, radius } = buildGaussianKernel1D(sigmas[0], nx);
    for (let z = 0; z < nz; z += 1) {
      const zOff = z * plane;
      for (let y = 0; y < ny; y += 1) {
        const rowOff = zOff + y * nx;
        for (let x = 0; x < nx; x += 1) {
          let acc = 0;
          const kMin = Math.max(-radius, -x);
          const kMax = Math.min(radius, nx - 1 - x);
          for (let k = kMin; k <= kMax; k += 1) {
            acc += cur[rowOff + x + k] * kernel[k + radius];
          }
          next[rowOff + x] = acc;
        }
      }
    }
    [cur, next] = [next, cur];
  }

  // Axis Y
  if (ny > 1 && sigmas[1] > 0) {
    const { kernel, radius } = buildGaussianKernel1D(sigmas[1], ny);
    for (let z = 0; z < nz; z += 1) {
      const zOff = z * plane;
      for (let y = 0; y < ny; y += 1) {
        const kMin = Math.max(-radius, -y);
        const kMax = Math.min(radius, ny - 1 - y);
        const dstRow = zOff + y * nx;
        for (let x = 0; x < nx; x += 1) {
          let acc = 0;
          for (let k = kMin; k <= kMax; k += 1) {
            acc += cur[zOff + (y + k) * nx + x] * kernel[k + radius];
          }
          next[dstRow + x] = acc;
        }
      }
    }
    [cur, next] = [next, cur];
  }

  // Axis Z
  if (nz > 1 && sigmas[2] > 0) {
    const { kernel, radius } = buildGaussianKernel1D(sigmas[2], nz);
    for (let z = 0; z < nz; z += 1) {
      const kMin = Math.max(-radius, -z);
      const kMax = Math.min(radius, nz - 1 - z);
      const dstPlane = z * plane;
      for (let p = 0; p < plane; p += 1) {
        let acc = 0;
        for (let k = kMin; k <= kMax; k += 1) {
          acc += cur[(z + k) * plane + p] * kernel[k + radius];
        }
        next[dstPlane + p] = acc;
      }
    }
    [cur, next] = [next, cur];
  }

  return cur;
}

/**
 * Compute voxel spacing in mm from affine column norms and reject sheared affines.
 */
export function voxelSpacingFromAffine(affine) {
  const cols = [0, 1, 2].map((c) => [affine[0][c], affine[1][c], affine[2][c]]);
  const norms = cols.map((v) => Math.hypot(v[0], v[1], v[2]));
  if (norms.some((n) => !Number.isFinite(n) || n <= 1e-9)) {
    throw new Error("Invalid NIfTI affine: non-positive voxel spacing.");
  }
  const unit = cols.map((v, i) => [v[0] / norms[i], v[1] / norms[i], v[2] / norms[i]]);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const maxCos = Math.max(
    Math.abs(dot(unit[0], unit[1])),
    Math.abs(dot(unit[0], unit[2])),
    Math.abs(dot(unit[1], unit[2]))
  );
  if (maxCos > 1e-3) {
    throw new Error("Sheared NIfTI affine is not supported for separable physical-mm Gaussian smoothing.");
  }
  return norms;
}

/**
 * Normalized-convolution masked 3D Gaussian smoothing over valid voxels.
 * Explicitly zeros invalid/NaN numerator entries so 0 * NaN never contaminates output.
 */
export function maskedGaussianSmooth3D(values, validMask, outputMask, dims, spacingMm, fwhmMm) {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  if (!(fwhmMm > 0)) {
    const out = new Float64Array(total);
    let filledCount = 0;
    for (let i = 0; i < total; i += 1) {
      if (validMask[i] && Number.isFinite(values[i])) {
        out[i] = values[i];
        filledCount += 1;
      } else {
        out[i] = NaN;
      }
    }
    return { data: out, filledCount, sigmasVox: [0, 0, 0], radiiVox: [0, 0, 0] };
  }

  const sigmasVox = [0, 1, 2].map((d) => (dims[d] > 1 ? (fwhmMm * FWHM_TO_SIGMA) / spacingMm[d] : 0));
  const radiiVox = sigmasVox.map((s) => (s > 0 ? Math.ceil(4 * s) : 0));

  const numIn = new Float64Array(total);
  const denIn = new Float64Array(total);
  for (let i = 0; i < total; i += 1) {
    if (validMask[i] && Number.isFinite(values[i])) {
      numIn[i] = values[i];
      denIn[i] = 1;
    }
  }

  const numOut = convolve3dConstantZero(numIn, nx, ny, nz, sigmasVox);
  const denOut = convolve3dConstantZero(denIn, nx, ny, nz, sigmasVox);

  const out = new Float64Array(total);
  let filledCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (outputMask[i] && denOut[i] > 1e-6) {
      out[i] = numOut[i] / denOut[i];
      filledCount += 1;
    } else {
      out[i] = NaN;
    }
  }
  return { data: out, filledCount, sigmasVox, radiiVox };
}
