// Separable 1D/3D Gaussian kernels and smoothing (clamped and reflect boundaries).

export function gaussianKernel1d(sigmaVoxels, { truncate = 3, minSigma = 0.05 } = {}) {
  if (!Number.isFinite(sigmaVoxels) || sigmaVoxels <= minSigma) return Float32Array.of(1);
  const radius = Math.max(1, Math.ceil(sigmaVoxels * truncate));
  const k = new Float32Array(2 * radius + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i += 1) {
    const w = Math.exp(-0.5 * (i / sigmaVoxels) ** 2);
    k[i + radius] = w;
    sum += w;
  }
  for (let i = 0; i < k.length; i += 1) k[i] /= sum;
  return k;
}

/**
 * Separable 3D Gaussian blur in physical mm (clamped boundary).
 * `sigmaMm` may be a scalar (isotropic mm) or a 3-element array `[sx, sy, sz]` in mm.
 */
export function gaussianSmooth3d(data, dims, spacingMm = [1, 1, 1], sigmaMm = 1, { truncate = 3 } = {}) {
  const sigmas = Array.isArray(sigmaMm) ? sigmaMm : [sigmaMm, sigmaMm, sigmaMm];
  if (sigmas.every((s) => !Number.isFinite(s) || s <= 0)) return Float32Array.from(data);
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  const kx = gaussianKernel1d(sigmas[0] / spacingMm[0], { truncate });
  const ky = gaussianKernel1d(sigmas[1] / spacingMm[1], { truncate });
  const kz = gaussianKernel1d(sigmas[2] / spacingMm[2], { truncate });

  const tmp1 = new Float32Array(data.length);
  const rx = (kx.length - 1) >> 1;
  for (let z = 0; z < nz; z += 1) {
    const zBase = z * slice;
    for (let y = 0; y < ny; y += 1) {
      const rowBase = zBase + y * nx;
      for (let x = 0; x < nx; x += 1) {
        let acc = 0;
        for (let d = -rx; d <= rx; d += 1) {
          const xx = Math.min(nx - 1, Math.max(0, x + d));
          acc += data[rowBase + xx] * kx[d + rx];
        }
        tmp1[rowBase + x] = acc;
      }
    }
  }

  const tmp2 = new Float32Array(data.length);
  const ry = (ky.length - 1) >> 1;
  for (let z = 0; z < nz; z += 1) {
    const zBase = z * slice;
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        let acc = 0;
        for (let d = -ry; d <= ry; d += 1) {
          const yy = Math.min(ny - 1, Math.max(0, y + d));
          acc += tmp1[zBase + yy * nx + x] * ky[d + ry];
        }
        tmp2[zBase + y * nx + x] = acc;
      }
    }
  }

  const out = new Float32Array(data.length);
  const rz = (kz.length - 1) >> 1;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      const yOff = y * nx;
      for (let x = 0; x < nx; x += 1) {
        let acc = 0;
        for (let d = -rz; d <= rz; d += 1) {
          const zz = Math.min(nz - 1, Math.max(0, z + d));
          acc += tmp2[zz * slice + yOff + x] * kz[d + rz];
        }
        out[z * slice + yOff + x] = acc;
      }
    }
  }
  return out;
}

function reflectIndex(i, n) {
  const p = ((i % (2 * n)) + 2 * n) % (2 * n);
  return p < n ? p : 2 * n - 1 - p;
}

/**
 * Separable 3D Gaussian filter matching `scipy.ndimage.gaussian_filter(..., mode='reflect', truncate=4)`
 * in voxel units `[sx, sy, sz]`.
 */
export function gaussianSmooth3dReflect(data, dims, sigmasVoxels, { truncate = 4 } = {}) {
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  let current = data;
  for (let axis = 0; axis < 3; axis += 1) {
    const sigma = sigmasVoxels[axis];
    const radius = Math.floor(truncate * sigma + 0.5);
    if (sigma < 1e-15 || radius === 0) continue;
    const kernel = new Float64Array(2 * radius + 1);
    let sum = 0;
    for (let i = 0; i < kernel.length; i += 1) {
      const w = Math.exp(-0.5 * ((i - radius) / sigma) ** 2);
      kernel[i] = w;
      sum += w;
    }
    for (let i = 0; i < kernel.length; i += 1) kernel[i] /= sum;
    const out = new Float32Array(data.length);
    const stride = axis === 0 ? 1 : axis === 1 ? nx : slice;
    const len = dims[axis];
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const idx = x + nx * (y + ny * z);
          const pos = axis === 0 ? x : axis === 1 ? y : z;
          const base = idx - pos * stride;
          let value = 0;
          for (let k = -radius; k <= radius; k += 1) {
            value += current[base + reflectIndex(pos + k, len) * stride] * kernel[k + radius];
          }
          out[idx] = value;
        }
      }
    }
    current = out;
  }
  return current;
}
