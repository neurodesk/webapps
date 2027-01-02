// 3D volumetric resampling primitives:
// - Spacing-based trilinear & nearest resampling (Fortran order)
// - Affine-driven world-space trilinear & nearest resampling (nibabel resample_from_to)
// - Separable C-order zoom (scipy.ndimage.zoom order 0/1)
// - Anisotropic-aware cubic B-spline / linear / nearest resampling (nnU-Net default_resampling)
import { assertDims, index3D } from './geometry.js';

export function computeResampledDims(dims, srcSpacing, targetSpacing) {
  assertDims(dims);
  return [
    Math.max(1, Math.round((dims[0] * srcSpacing[0]) / targetSpacing[0])),
    Math.max(1, Math.round((dims[1] * srcSpacing[1]) / targetSpacing[1])),
    Math.max(1, Math.round((dims[2] * srcSpacing[2]) / targetSpacing[2])),
  ];
}

export function resampleVolume(data, dims, srcSpacing, targetSpacing) {
  const actualTarget = targetSpacing.map((value, index) => (value < 0 ? srcSpacing[index] : value));
  const newDims = computeResampledDims(dims, srcSpacing, actualTarget);
  const [nx, ny, nz] = dims;
  const [nnx, nny, nnz] = newDims;
  const result = new Float32Array(nnx * nny * nnz);
  const scaleX = (nx - 1) / Math.max(nnx - 1, 1);
  const scaleY = (ny - 1) / Math.max(nny - 1, 1);
  const scaleZ = (nz - 1) / Math.max(nnz - 1, 1);

  for (let z = 0; z < nnz; z += 1) {
    const sourceZ = z * scaleZ;
    const z0 = Math.floor(sourceZ);
    const z1 = Math.min(z0 + 1, nz - 1);
    const wz = sourceZ - z0;
    for (let y = 0; y < nny; y += 1) {
      const sourceY = y * scaleY;
      const y0 = Math.floor(sourceY);
      const y1 = Math.min(y0 + 1, ny - 1);
      const wy = sourceY - y0;
      for (let x = 0; x < nnx; x += 1) {
        const sourceX = x * scaleX;
        const x0 = Math.floor(sourceX);
        const x1 = Math.min(x0 + 1, nx - 1);
        const wx = sourceX - x0;
        const c000 = data[index3D(x0, y0, z0, dims)];
        const c100 = data[index3D(x1, y0, z0, dims)];
        const c010 = data[index3D(x0, y1, z0, dims)];
        const c110 = data[index3D(x1, y1, z0, dims)];
        const c001 = data[index3D(x0, y0, z1, dims)];
        const c101 = data[index3D(x1, y0, z1, dims)];
        const c011 = data[index3D(x0, y1, z1, dims)];
        const c111 = data[index3D(x1, y1, z1, dims)];
        const c00 = c000 * (1 - wx) + c100 * wx;
        const c10 = c010 * (1 - wx) + c110 * wx;
        const c01 = c001 * (1 - wx) + c101 * wx;
        const c11 = c011 * (1 - wx) + c111 * wx;
        const c0 = c00 * (1 - wy) + c10 * wy;
        const c1 = c01 * (1 - wy) + c11 * wy;
        result[index3D(x, y, z, newDims)] = c0 * (1 - wz) + c1 * wz;
      }
    }
  }

  return { data: result, dims: newDims, spacing: actualTarget };
}

export function resampleLabelsNearest(data, dims, targetDims, OutputCtor = Uint8Array) {
  const [nx, ny, nz] = dims;
  const [tx, ty, tz] = targetDims;
  const result = new OutputCtor(tx * ty * tz);
  for (let z = 0; z < tz; z += 1) {
    const sz = Math.min(Math.max(0, Math.floor(((z + 0.5) * nz) / tz)), nz - 1);
    for (let y = 0; y < ty; y += 1) {
      const sy = Math.min(Math.max(0, Math.floor(((y + 0.5) * ny) / ty)), ny - 1);
      for (let x = 0; x < tx; x += 1) {
        const sx = Math.min(Math.max(0, Math.floor(((x + 0.5) * nx) / tx)), nx - 1);
        result[index3D(x, y, z, targetDims)] = data[index3D(sx, sy, sz, dims)];
      }
    }
  }
  return result;
}

function invertAffine4Local(m) {
  const [[a00, a01, a02, t0], [a10, a11, a12, t1], [a20, a21, a22, t2]] = m;
  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-15) {
    throw new Error('Singular affine transform cannot be inverted.');
  }
  const invDet = 1 / det;
  const r00 = c00 * invDet;
  const r01 = c10 * invDet;
  const r02 = c20 * invDet;
  const r10 = c01 * invDet;
  const r11 = c11 * invDet;
  const r12 = c21 * invDet;
  const r20 = c02 * invDet;
  const r21 = c12 * invDet;
  const r22 = c22 * invDet;
  return [
    [r00, r01, r02, -(r00 * t0 + r01 * t1 + r02 * t2)],
    [r10, r11, r12, -(r10 * t0 + r11 * t1 + r12 * t2)],
    [r20, r21, r22, -(r20 * t0 + r21 * t1 + r22 * t2)],
    [0, 0, 0, 1],
  ];
}

function multiplyAffine4Local(a, b) {
  const out = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 1],
  ];
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      out[r][c] = a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c] + a[r][3] * (c === 3 ? 1 : 0);
    }
  }
  return out;
}

function clampIndex(idx, len) {
  if (idx < 0) return 0;
  if (idx >= len) return len - 1;
  return idx;
}

/**
 * Resample a 3D volume (NIfTI Fortran order) from `(srcDims, srcAffine)` to `(dstDims, dstAffine)`,
 * matching `nibabel.processing.resample_from_to(..., order=0|1, mode='grid-constant'|'nearest', cval=0)`.
 */
export function resampleAffineVolume(
  srcData,
  srcDims,
  srcAffine,
  dstDims,
  dstAffine,
  { order = 1, mode = 'grid-constant', cval = 0, OutputCtor = Float64Array } = {},
) {
  const [sx, sy, sz] = srcDims;
  const [dx, dy, dz] = dstDims;
  const nDst = dx * dy * dz;

  let sameGrid = sx === dx && sy === dy && sz === dz;
  if (sameGrid) {
    for (let r = 0; r < 3 && sameGrid; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        if (Math.abs(srcAffine[r][c] - dstAffine[r][c]) > 1e-6) {
          sameGrid = false;
          break;
        }
      }
    }
  }
  if (sameGrid) return OutputCtor.from(srcData);

  const M = multiplyAffine4Local(invertAffine4Local(srcAffine), dstAffine);
  const [[m00, m01, m02, m03], [m10, m11, m12, m13], [m20, m21, m22, m23]] = M;
  const out = new OutputCtor(nDst);
  const sPlane = sx * sy;
  const isNearestMode = mode === 'nearest';

  const sampleSrc = (ix, iy, iz) => {
    if (isNearestMode) {
      return srcData[clampIndex(ix, sx) + sx * clampIndex(iy, sy) + sPlane * clampIndex(iz, sz)];
    }
    if (ix < 0 || ix >= sx || iy < 0 || iy >= sy || iz < 0 || iz >= sz) return cval;
    return srcData[ix + sx * iy + sPlane * iz];
  };

  let idx = 0;
  if (order === 0) {
    for (let k = 0; k < dz; k += 1) {
      const uk = m02 * k + m03;
      const vk = m12 * k + m13;
      const wk = m22 * k + m23;
      for (let j = 0; j < dy; j += 1) {
        const ujk = m01 * j + uk;
        const vjk = m11 * j + vk;
        const wjk = m21 * j + wk;
        for (let i = 0; i < dx; i += 1) {
          out[idx] = sampleSrc(
            Math.floor(m00 * i + ujk + 0.5),
            Math.floor(m10 * i + vjk + 0.5),
            Math.floor(m20 * i + wjk + 0.5),
          );
          idx += 1;
        }
      }
    }
    return out;
  }

  for (let k = 0; k < dz; k += 1) {
    const uk = m02 * k + m03;
    const vk = m12 * k + m13;
    const wk = m22 * k + m23;
    for (let j = 0; j < dy; j += 1) {
      const ujk = m01 * j + uk;
      const vjk = m11 * j + vk;
      const wjk = m21 * j + wk;
      for (let i = 0; i < dx; i += 1) {
        const u = m00 * i + ujk;
        const v = m10 * i + vjk;
        const w = m20 * i + wjk;
        if (!isNearestMode && (u <= -1 || u >= sx || v <= -1 || v >= sy || w <= -1 || w >= sz)) {
          out[idx] = cval;
          idx += 1;
          continue;
        }
        const i0 = Math.floor(u);
        const j0 = Math.floor(v);
        const k0 = Math.floor(w);
        const fx = u - i0;
        const fy = v - j0;
        const fz = w - k0;
        const wx0 = 1 - fx;
        const wy0 = 1 - fy;
        const wz0 = 1 - fz;

        const c00 = sampleSrc(i0, j0, k0) * wx0 + sampleSrc(i0 + 1, j0, k0) * fx;
        const c10 = sampleSrc(i0, j0 + 1, k0) * wx0 + sampleSrc(i0 + 1, j0 + 1, k0) * fx;
        const c01 = sampleSrc(i0, j0, k0 + 1) * wx0 + sampleSrc(i0 + 1, j0, k0 + 1) * fx;
        const c11 = sampleSrc(i0, j0 + 1, k0 + 1) * wx0 + sampleSrc(i0 + 1, j0 + 1, k0 + 1) * fx;
        out[idx] = (c00 * wy0 + c10 * fy) * wz0 + (c01 * wy0 + c11 * fy) * fz;
        idx += 1;
      }
    }
  }
  return out;
}

/**
 * Separable 1D resampling matching `scipy.ndimage.zoom(data, zoom, mode='nearest', order=0|1)`
 * on C-order `[D, H, W]` arrays.
 */
export function resampleZoomAxis(data, shape, axis, newSize, order = 1) {
  const oldSize = shape[axis];
  if (oldSize === newSize) return { data, shape };
  const next = [...shape];
  next[axis] = newSize;
  const OutType = order === 0 ? data.constructor : Float32Array;
  const out = new OutType(next[0] * next[1] * next[2]);
  const stridesOf = (dims) => [dims[1] * dims[2], dims[2], 1];
  const inStrides = stridesOf(shape);
  const outStrides = stridesOf(next);
  const inStride = inStrides[axis];
  const outStride = outStrides[axis];
  const [p, q] = [0, 1, 2].filter((a) => a !== axis);

  const idx0 = new Int32Array(newSize);
  const idx1 = new Int32Array(newSize);
  const frac = new Float32Array(newSize);
  const scale = newSize > 1 ? (oldSize - 1) / (newSize - 1) : 0;
  for (let o = 0; o < newSize; o += 1) {
    const x = o * scale;
    if (order === 0) {
      idx0[o] = Math.min(Math.max(Math.floor(x + 0.5), 0), oldSize - 1);
    } else {
      const f = Math.min(Math.max(Math.floor(x), 0), oldSize - 1);
      idx0[o] = f;
      idx1[o] = Math.min(f + 1, oldSize - 1);
      frac[o] = x - f;
    }
  }

  for (let i = 0; i < shape[p]; i += 1) {
    const inP = i * inStrides[p];
    const outP = i * outStrides[p];
    for (let j = 0; j < shape[q]; j += 1) {
      const inBase = inP + j * inStrides[q];
      const outBase = outP + j * outStrides[q];
      if (order === 0) {
        for (let k = 0; k < newSize; k += 1) {
          out[outBase + k * outStride] = data[inBase + idx0[k] * inStride];
        }
      } else {
        for (let k = 0; k < newSize; k += 1) {
          const v0 = data[inBase + idx0[k] * inStride];
          const v1 = data[inBase + idx1[k] * inStride];
          out[outBase + k * outStride] = v0 + (v1 - v0) * frac[k];
        }
      }
    }
  }
  return { data: out, shape: next };
}

export function resampleZoom(data, shape, newShape, order = 1) {
  if (shape.every((n, a) => n === newShape[a])) return data;
  let current = { data, shape };
  for (const axis of [0, 1, 2]) {
    current = resampleZoomAxis(current.data, current.shape, axis, newShape[axis], order);
  }
  return current.data;
}

const SPLINE_POLE = Math.sqrt(3) - 2;
const SPLINE_PAD = 12;

/** Cubic B-spline coefficients of a 1D line (matching scipy `spline_filter1d` with edge padding 12). */
export function splineCoefficients(line) {
  const n = line.length + 2 * SPLINE_PAD;
  const c = new Float64Array(n);
  for (let i = 0; i < n; i += 1) c[i] = 6 * line[Math.min(Math.max(i - SPLINE_PAD, 0), line.length - 1)];
  const zn = SPLINE_POLE ** (n - 1);
  let z = SPLINE_POLE;
  let first = c[0] + zn * c[n - 1];
  for (let i = 1; i < n - 1; i += 1) {
    first += z * (c[i] + zn * c[n - 1 - i]);
    z *= SPLINE_POLE;
  }
  c[0] = first / (1 - zn * zn);
  for (let i = 1; i < n; i += 1) c[i] += SPLINE_POLE * c[i - 1];
  c[n - 1] = ((SPLINE_POLE * c[n - 2] + c[n - 1]) * SPLINE_POLE) / (SPLINE_POLE * SPLINE_POLE - 1);
  for (let i = n - 2; i >= 0; i -= 1) c[i] = SPLINE_POLE * (c[i + 1] - c[i]);
  return c;
}

const LINE_KERNELS = {
  cubic: (line, out) => {
    const c = splineCoefficients(line);
    const scale = line.length / out.length;
    for (let o = 0; o < out.length; o += 1) {
      const x = (o + 0.5) * scale - 0.5 + SPLINE_PAD;
      const f = Math.floor(x);
      const t = x - f;
      const w0 = ((1 - t) ** 3) / 6;
      const w1 = (4 - 6 * t * t + 3 * t ** 3) / 6;
      const w2 = (1 + 3 * t + 3 * t * t - 3 * t ** 3) / 6;
      const w3 = (t ** 3) / 6;
      out[o] =
        w0 * c[Math.min(Math.max(f - 1, 0), c.length - 1)]
        + w1 * c[Math.min(Math.max(f, 0), c.length - 1)]
        + w2 * c[Math.min(Math.max(f + 1, 0), c.length - 1)]
        + w3 * c[Math.min(Math.max(f + 2, 0), c.length - 1)];
    }
  },
  linear: (line, out) => {
    const scale = line.length / out.length;
    for (let o = 0; o < out.length; o += 1) {
      const x = Math.min(Math.max((o + 0.5) * scale - 0.5, 0), line.length - 1);
      const f = Math.floor(x);
      const t = x - f;
      out[o] = line[f] * (1 - t) + line[Math.min(f + 1, line.length - 1)] * t;
    }
  },
  nearest: (line, out) => {
    const scale = line.length / out.length;
    for (let o = 0; o < out.length; o += 1) {
      out[o] = line[Math.min(Math.max(Math.floor((o + 0.5) * scale), 0), line.length - 1)];
    }
  },
};

export function resampleAxis(data, shape, axis, size, modeOrKernel) {
  if (shape[axis] === size) return { data, shape };
  const kernel = typeof modeOrKernel === 'function' ? modeOrKernel : LINE_KERNELS[modeOrKernel];
  if (!kernel) throw new Error(`Unknown resampling kernel: ${modeOrKernel}`);
  const next = [...shape];
  next[axis] = size;
  const out = new Float32Array(next[0] * next[1] * next[2]);
  const stride = (dims) => [dims[1] * dims[2], dims[2], 1][axis];
  const inStride = stride(shape);
  const outStride = stride(next);
  const [p, q] = [0, 1, 2].filter((a) => a !== axis);
  const line = new Float64Array(shape[axis]);
  const result = new Float64Array(size);
  for (let i = 0; i < shape[p]; i += 1) {
    for (let j = 0; j < shape[q]; j += 1) {
      const at = (dims) => i * [dims[1] * dims[2], dims[2], 1][p] + j * [dims[1] * dims[2], dims[2], 1][q];
      const inBase = at(shape);
      const outBase = at(next);
      for (let k = 0; k < shape[axis]; k += 1) line[k] = data[inBase + k * inStride];
      kernel(line, result);
      for (let k = 0; k < size; k += 1) out[outBase + k * outStride] = result[k];
    }
  }
  return { data: out, shape: next };
}

function sliceIndices(shape, axis, index) {
  const [p, q] = [0, 1, 2].filter((a) => a !== axis);
  const strides = [shape[1] * shape[2], shape[2], 1];
  const list = new Int32Array(shape[p] * shape[q]);
  let n = 0;
  for (let i = 0; i < shape[p]; i += 1) {
    for (let j = 0; j < shape[q]; j += 1) {
      list[n] = index * strides[axis] + i * strides[p] + j * strides[q];
      n += 1;
    }
  }
  return list;
}

export function anisotropicAxis(spacing, anisotropyThreshold = 3) {
  const max = Math.max(...spacing);
  if (max / Math.min(...spacing) <= anisotropyThreshold) return null;
  const axes = [0, 1, 2].filter((a) => spacing[a] === max);
  return axes.length === 1 ? axes[0] : null;
}

/**
 * nnU-Net `default_resampling.py` (`skimage.transform.resize` / `scipy.ndimage.zoom` with
 * `grid_mode=True, mode='nearest'`, clipped to the input range, handling anisotropic axes
 * by in-plane interpolation + nearest along the coarse axis).
 */
export function resampleAnisotropic(data, shape, newShape, spacing, newSpacing, order = 3) {
  if (shape.every((n, a) => n === newShape[a])) return data;
  const kernel = order === 3 ? LINE_KERNELS.cubic : order === 0 ? LINE_KERNELS.nearest : LINE_KERNELS.linear;
  const axis = anisotropicAxis(spacing) ?? anisotropicAxis(newSpacing);
  let volume = { data, shape };
  for (const a of [0, 1, 2]) {
    if (a !== axis) volume = resampleAxis(volume.data, volume.shape, a, newShape[a], kernel);
  }
  const range = (values, indices) => {
    let min = Infinity;
    let max = -Infinity;
    for (const i of indices) {
      if (values[i] < min) min = values[i];
      if (values[i] > max) max = values[i];
    }
    return [min, max];
  };
  if (axis === null) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < data.length; i += 1) {
      if (data[i] < min) min = data[i];
      if (data[i] > max) max = data[i];
    }
    for (let i = 0; i < volume.data.length; i += 1) {
      volume.data[i] = Math.min(Math.max(volume.data[i], min), max);
    }
    return volume.data;
  }
  for (let k = 0; k < shape[axis]; k += 1) {
    const [min, max] = range(data, sliceIndices(shape, axis, k));
    for (const i of sliceIndices(volume.shape, axis, k)) {
      volume.data[i] = Math.min(Math.max(volume.data[i], min), max);
    }
  }
  return resampleAxis(volume.data, volume.shape, axis, newShape[axis], LINE_KERNELS.nearest).data;
}
