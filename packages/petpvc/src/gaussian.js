// Exact port of ITK v5.4.8 GaussianOperator (itkGaussianOperator.hxx:26-196) and
// DiscreteGaussianImageFilter (itkDiscreteGaussianImageFilter.hxx:215-223, .h:101-118)
// as used by UCL/PETPVC v1.2.12 (Apache-2.0).

export const ITK_DEFAULT_MAX_ERROR = 0.01;
export const ITK_DEFAULT_MAX_KERNEL_WIDTH = 32; // half-kernel cap -> up to 65 symmetric taps (offsets -32..+32)
export const MAX_FWHM_VOXELS = 29; // above ~29 voxels ITK truncates the PSF; above ~62.7 voxels exp(t) overflows

const FWHM_TO_SIGMA = 2.0 * Math.sqrt(2.0 * Math.log(2.0));

/**
 * Convert physical PSF FWHM (mm) along voxel axes (i, j, k) to physical variance (mm^2)
 * using float32 arithmetic matching PETPVC.cxx:61,208-216.
 */
export function fwhmToVarianceMm(fwhmMm) {
  if (!Array.isArray(fwhmMm) || fwhmMm.length !== 3) {
    throw new Error(`PSF FWHM must be a 3-element [x, y, z] array in mm.`);
  }
  return fwhmMm.map((raw) => {
    const f = Math.fround(raw);
    if (!Number.isFinite(f) || f < 0) {
      throw new Error(`PSF FWHM must be a finite non-negative number (got ${raw}).`);
    }
    const sigma = Math.fround(f / FWHM_TO_SIGMA);
    return Math.fround(sigma * sigma);
  });
}

/**
 * Validate physical FWHM (mm) against voxel spacing (mm) and return voxel-space variances.
 * Rejects FWHM / spacing > MAX_FWHM_VOXELS where upstream ITK silently truncates the PSF.
 */
export function resolveVoxelVariances(fwhmMm, spacingMm) {
  if (!Array.isArray(spacingMm) || spacingMm.length !== 3) {
    throw new Error(`Voxel spacing must be a 3-element [x, y, z] array in mm.`);
  }
  const varianceMm = fwhmToVarianceMm(fwhmMm);
  const voxelVariances = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const sp = spacingMm[axis];
    if (!Number.isFinite(sp) || sp <= 0) {
      throw new Error(`Invalid voxel spacing along axis ${axis}: ${sp} mm.`);
    }
    const ratio = fwhmMm[axis] / sp;
    if (ratio > MAX_FWHM_VOXELS) {
      throw new Error(
        `PSF FWHM along axis ${axis} (${fwhmMm[axis]} mm = ${ratio.toFixed(1)} voxels) exceeds the ${MAX_FWHM_VOXELS}-voxel limit where ITK's 65-tap discrete Gaussian truncates the PSF.`,
      );
    }
    voxelVariances[axis] = varianceMm[axis] > 0 ? varianceMm[axis] / (sp * sp) : 0;
  }
  return { varianceMm, voxelVariances };
}

/** Exact port of ITK v5.4.8 GaussianOperator::ModifiedBesselI0 (itkGaussianOperator.hxx:80-105). */
export function modifiedBesselI0(y) {
  const d = Math.abs(y);
  if (d < 3.75) {
    let m = y / 3.75;
    m *= m;
    return 1.0 + m * (
      3.5156229 + m * (
        3.0899424 + m * (
          1.2067492 + m * (
            0.2659732 + m * (
              0.360768e-1 + m * 0.45813e-2
            )
          )
        )
      )
    );
  }
  const m = 3.75 / d;
  return (Math.exp(d) / Math.sqrt(d)) * (
    0.39894228 + m * (
      0.1328592e-1 + m * (
        0.225319e-2 + m * (
          -0.157565e-2 + m * (
            0.916281e-2 + m * (
              -0.2057706e-1 + m * (
                0.2635537e-1 + m * (
                  -0.1647633e-1 + m * 0.392377e-2
                )
              )
            )
          )
        )
      )
    )
  );
}

/** Exact port of ITK v5.4.8 GaussianOperator::ModifiedBesselI1 (itkGaussianOperator.hxx:109-140). */
export function modifiedBesselI1(y) {
  const d = Math.abs(y);
  let acc;
  if (d < 3.75) {
    let m = y / 3.75;
    m *= m;
    acc = d * (
      0.5 + m * (
        0.87890594 + m * (
          0.51498869 + m * (
            0.15084934 + m * (
              0.2658733e-1 + m * (
                0.301532e-2 + m * 0.32411e-3
              )
            )
          )
        )
      )
    );
  } else {
    const m = 3.75 / d;
    acc = 0.2282967e-1 + m * (-0.2895312e-1 + m * (0.1787654e-1 - m * 0.420059e-2));
    acc = 0.39894228 + m * (-0.3988024e-1 + m * (-0.362018e-2 + m * (0.163801e-2 + m * (-0.1031555e-1 + m * acc))));
    acc *= Math.exp(d) / Math.sqrt(d);
  }
  return y < 0.0 ? -acc : acc;
}

/** Exact port of ITK v5.4.8 GaussianOperator::ModifiedBesselI (itkGaussianOperator.hxx:144-196). */
export function modifiedBesselI(n, y) {
  if (n < 2) {
    throw new RangeError(`ModifiedBesselI requires order n >= 2 (got ${n}).`);
  }
  if (y === 0.0) return 0.0;
  const ACCURACY = 40.0;
  const toy = 2.0 / Math.abs(y);
  let qip = 0.0;
  let acc = 0.0;
  let qi = 1.0;

  const jStart = 2 * (n + Math.trunc(Math.sqrt(ACCURACY * n)));
  for (let j = jStart; j > 0; j--) {
    const qim = qip + j * toy * qi;
    qip = qi;
    qi = qim;
    if (Math.abs(qi) > 1.0e10) {
      acc *= 1.0e-10;
      qi *= 1.0e-10;
      qip *= 1.0e-10;
    }
    if (j === n) {
      acc = qip;
    }
  }
  acc *= modifiedBesselI0(y) / qi;
  return (y < 0.0 && (n & 1)) ? -acc : acc;
}

/**
 * Generate symmetric 1D discrete Gaussian kernel weights (Float64Array) matching ITK v5.4.8
 * `itk::GaussianOperator::GenerateCoefficients()`.
 * Returns `null` when `variance <= 0` (identity pass).
 */
export function generateItkGaussianKernel(
  variance,
  {
    maxError = ITK_DEFAULT_MAX_ERROR,
    maxKernelWidth = ITK_DEFAULT_MAX_KERNEL_WIDTH,
  } = {},
) {
  if (!Number.isFinite(variance) || variance < 0) {
    throw new Error(`Invalid Gaussian variance: ${variance}`);
  }
  if (variance === 0) return null;

  const et = Math.exp(-variance);
  const cap = 1.0 - maxError;
  const half = [];
  let sum = 0.0;

  const c0 = et * modifiedBesselI0(variance);
  half.push(c0);
  sum += c0;

  const c1 = et * modifiedBesselI1(variance);
  half.push(c1);
  sum += c1 * 2.0;

  for (let i = 2; sum < cap; i++) {
    const ci = et * modifiedBesselI(i, variance);
    half.push(ci);
    sum += ci * 2.0;
    if (ci <= 0.0) break;
    // Exact ITK check: `coeff.size() > m_MaximumKernelWidth` AFTER appending -> up to 33 half-entries (radius 32, 65 taps).
    if (half.length > maxKernelWidth) break;
  }

  for (let i = 0; i < half.length; i++) {
    half[i] /= sum;
  }

  const radius = half.length - 1;
  const kernel = new Float64Array(2 * radius + 1);
  for (let i = 0; i < radius; i++) {
    kernel[i] = half[radius - i];
    kernel[2 * radius - i] = half[radius - i];
  }
  kernel[radius] = half[0];
  return kernel;
}

function convolveZ(src, dst, nx, ny, nz, kernel) {
  const radius = (kernel.length - 1) >> 1;
  const plane = nx * ny;
  const lastZ = nz - 1;
  for (let z = 0; z < nz; z++) {
    const dstBase = z * plane;
    dst.fill(0, dstBase, dstBase + plane);
    for (let k = -radius; k <= radius; k++) {
      const w = kernel[k + radius];
      let sz = z + k;
      if (sz < 0) sz = 0;
      else if (sz > lastZ) sz = lastZ;
      const srcBase = sz * plane;
      for (let i = 0; i < plane; i++) {
        dst[dstBase + i] += w * src[srcBase + i];
      }
    }
  }
}

function convolveY(src, dst, nx, ny, nz, kernel) {
  const radius = (kernel.length - 1) >> 1;
  const plane = nx * ny;
  const lastY = ny - 1;
  for (let z = 0; z < nz; z++) {
    const zBase = z * plane;
    for (let y = 0; y < ny; y++) {
      const dstRow = zBase + y * nx;
      dst.fill(0, dstRow, dstRow + nx);
      for (let k = -radius; k <= radius; k++) {
        const w = kernel[k + radius];
        let sy = y + k;
        if (sy < 0) sy = 0;
        else if (sy > lastY) sy = lastY;
        const srcRow = zBase + sy * nx;
        for (let x = 0; x < nx; x++) {
          dst[dstRow + x] += w * src[srcRow + x];
        }
      }
    }
  }
}

function convolveX(src, dst, nx, ny, nz, kernel) {
  const radius = (kernel.length - 1) >> 1;
  const rows = ny * nz;
  const lastX = nx - 1;
  const innerStart = Math.min(radius, nx);
  const innerEnd = Math.max(innerStart, nx - radius);

  for (let r = 0; r < rows; r++) {
    const base = r * nx;
    // Left clamped boundary
    for (let x = 0; x < innerStart; x++) {
      let acc = 0.0;
      for (let k = -radius; k <= radius; k++) {
        let sx = x + k;
        if (sx < 0) sx = 0;
        else if (sx > lastX) sx = lastX;
        acc += kernel[k + radius] * src[base + sx];
      }
      dst[base + x] = acc;
    }
    // Interior (no clamping needed)
    for (let x = innerStart; x < innerEnd; x++) {
      let acc = 0.0;
      const start = base + x - radius;
      for (let t = 0; t < kernel.length; t++) {
        acc += kernel[t] * src[start + t];
      }
      dst[base + x] = acc;
    }
    // Right clamped boundary
    for (let x = innerEnd; x < nx; x++) {
      let acc = 0.0;
      for (let k = -radius; k <= radius; k++) {
        let sx = x + k;
        if (sx < 0) sx = 0;
        else if (sx > lastX) sx = lastX;
        acc += kernel[k + radius] * src[base + sx];
      }
      dst[base + x] = acc;
    }
  }
}

/**
 * Reusable 3D discrete Gaussian convolver matching ITK v5.4.8 `DiscreteGaussianImageFilter`:
 * Z -> Y -> X separable pass order, `Float64Array` intermediate buffers (`double`),
 * `ZeroFluxNeumann` boundary clamping, and one final cast to `Float32Array`.
 */
export function createGaussianConvolver(dims, spacingMm, fwhmMm) {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const { varianceMm, voxelVariances } = resolveVoxelVariances(fwhmMm, spacingMm);
  const kernels = voxelVariances.map((v) => generateItkGaussianKernel(v));
  const bufA = new Float64Array(n);
  const bufB = new Float64Array(n);

  return {
    varianceMm,
    voxelVariances,
    kernels,
    /** Blur `src` (`Float32Array` or `Float64Array`) into `out` (`Float32Array`, allocated if omitted). */
    blur(src, out = new Float32Array(n)) {
      if (!kernels[0] && !kernels[1] && !kernels[2]) {
        for (let i = 0; i < n; i++) out[i] = src[i];
        return out;
      }
      for (let i = 0; i < n; i++) bufA[i] = src[i];
      let cur = bufA;
      let nxt = bufB;

      // ITK DiscreteGaussianImageFilter processes axes in reverse order: Z (2) -> Y (1) -> X (0).
      if (kernels[2]) {
        convolveZ(cur, nxt, nx, ny, nz, kernels[2]);
        [cur, nxt] = [nxt, cur];
      }
      if (kernels[1]) {
        convolveY(cur, nxt, nx, ny, nz, kernels[1]);
        [cur, nxt] = [nxt, cur];
      }
      if (kernels[0]) {
        convolveX(cur, nxt, nx, ny, nz, kernels[0]);
        [cur, nxt] = [nxt, cur];
      }

      for (let i = 0; i < n; i++) out[i] = cur[i];
      return out;
    },
  };
}
