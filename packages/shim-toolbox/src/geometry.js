// Spatial geometry, affine resampling, 3D Euclidean distance transform, morphological masks,
// thin-volume extension, and slice grouping.
// Ported from Shimming Toolbox (v1.5.0, GPL-3.0-only):
//   - shimmingtoolbox/coils/coordinates.py
//   - shimmingtoolbox/masking/mask_utils.py
//   - shimmingtoolbox/shim/sequencer.py (define_slices, extend_fmap_to_kernel_size)

export function invertAffine4x4(m) {
  const a00 = m[0][0], a01 = m[0][1], a02 = m[0][2], t0 = m[0][3];
  const a10 = m[1][0], a11 = m[1][1], a12 = m[1][2], t1 = m[1][3];
  const a20 = m[2][0], a21 = m[2][1], a22 = m[2][2], t2 = m[2][3];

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
    throw new Error("Singular affine transform cannot be inverted.");
  }
  const invDet = 1 / det;
  const r00 = c00 * invDet, r01 = c10 * invDet, r02 = c20 * invDet;
  const r10 = c01 * invDet, r11 = c11 * invDet, r12 = c21 * invDet;
  const r20 = c02 * invDet, r21 = c12 * invDet, r22 = c22 * invDet;

  return [
    [r00, r01, r02, -(r00 * t0 + r01 * t1 + r02 * t2)],
    [r10, r11, r12, -(r10 * t0 + r11 * t1 + r12 * t2)],
    [r20, r21, r22, -(r20 * t0 + r21 * t1 + r22 * t2)],
    [0, 0, 0, 1],
  ];
}

export function multiplyAffine4x4(a, b) {
  const out = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 1],
  ];
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      out[r][c] =
        a[r][0] * b[0][c] +
        a[r][1] * b[1][c] +
        a[r][2] * b[2][c] +
        a[r][3] * b[3][c];
    }
  }
  return out;
}

export function gridsMatch(dimsA, affineA, dimsB, affineB, tol = 1e-5) {
  if (dimsA[0] !== dimsB[0] || dimsA[1] !== dimsB[1] || dimsA[2] !== dimsB[2]) return false;
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      if (Math.abs(affineA[r][c] - affineB[r][c]) > tol) return false;
    }
  }
  return true;
}

export function generateMeshgrid(dims, affine, isocenter = [0, 0, 0]) {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const z = new Float64Array(n);

  const a00 = affine[0][0], a01 = affine[0][1], a02 = affine[0][2], a03 = affine[0][3] - isocenter[0];
  const a10 = affine[1][0], a11 = affine[1][1], a12 = affine[1][2], a13 = affine[1][3] - isocenter[1];
  const a20 = affine[2][0], a21 = affine[2][1], a22 = affine[2][2], a23 = affine[2][3] - isocenter[2];

  let idx = 0;
  for (let k = 0; k < nz; k += 1) {
    const xk = a02 * k + a03;
    const yk = a12 * k + a13;
    const zk = a22 * k + a23;
    for (let j = 0; j < ny; j += 1) {
      const xjk = a01 * j + xk;
      const yjk = a11 * j + yk;
      const zjk = a21 * j + zk;
      for (let i = 0; i < nx; i += 1) {
        x[idx] = a00 * i + xjk;
        y[idx] = a10 * i + yjk;
        z[idx] = a20 * i + zjk;
        idx += 1;
      }
    }
  }
  return { x, y, z };
}

function clampIndex(idx, len) {
  if (idx < 0) return 0;
  if (idx >= len) return len - 1;
  return idx;
}

/**
 * Extend any axis whose length < minSize by repeating boundary slices symmetrically
 * and shifting the affine origin, matching shimmingtoolbox.shim.shim_utils.extend_slice.
 */
export function extendVolumeToKernelSize(data, dims, affine, minSize) {
  let curData = Float64Array.from(data);
  let curDims = [...dims];
  let curAff = affine.map((r) => [...r]);
  let extended = false;

  for (let axis = 0; axis < 3; axis += 1) {
    if (curDims[axis] >= minSize) continue;
    extended = true;
    const pad = Math.ceil((minSize - curDims[axis]) / 2);
    const [nx, ny, nz] = curDims;
    const nextDims = [...curDims];
    nextDims[axis] += 2 * pad;
    const [ox, oy, oz] = nextDims;
    const nextData = new Float64Array(ox * oy * oz);
    const srcPlane = nx * ny;
    const dstPlane = ox * oy;

    for (let k = 0; k < oz; k += 1) {
      const sk = axis === 2 ? clampIndex(k - pad, nz) : k;
      for (let j = 0; j < oy; j += 1) {
        const sj = axis === 1 ? clampIndex(j - pad, ny) : j;
        for (let i = 0; i < ox; i += 1) {
          const si = axis === 0 ? clampIndex(i - pad, nx) : i;
          nextData[i + j * ox + k * dstPlane] = curData[si + sj * nx + sk * srcPlane];
        }
      }
    }

    // Shift affine origin back by pad voxels along `axis`
    for (let r = 0; r < 3; r += 1) {
      curAff[r][3] -= curAff[r][axis] * pad;
    }
    curData = nextData;
    curDims = nextDims;
  }

  return { data: curData, dims: curDims, affine: curAff, extended };
}

/**
 * Resample a 3D volume (NIfTI Fortran order: i + nx*(j + ny*k)) from src grid to dst grid.
 * Matches nibabel.processing.resample_from_to(..., order=0|1, mode='grid-constant'|'nearest', cval=0).
 */
export function resampleVolume(
  srcData,
  srcDims,
  srcAffine,
  dstDims,
  dstAffine,
  { order = 1, mode = "grid-constant", cval = 0 } = {}
) {
  const [sx, sy, sz] = srcDims;
  const [dx, dy, dz] = dstDims;
  const nDst = dx * dy * dz;

  if (gridsMatch(srcDims, srcAffine, dstDims, dstAffine, 1e-6)) {
    return Float64Array.from(srcData);
  }

  const invSrc = invertAffine4x4(srcAffine);
  const M = multiplyAffine4x4(invSrc, dstAffine);
  const m00 = M[0][0], m01 = M[0][1], m02 = M[0][2], m03 = M[0][3];
  const m10 = M[1][0], m11 = M[1][1], m12 = M[1][2], m13 = M[1][3];
  const m20 = M[2][0], m21 = M[2][1], m22 = M[2][2], m23 = M[2][3];

  const out = new Float64Array(nDst);
  const sPlane = sx * sy;
  const isNearestMode = mode === "nearest";

  const sampleSrc = (ix, iy, iz) => {
    if (isNearestMode) {
      const cx = clampIndex(ix, sx);
      const cy = clampIndex(iy, sy);
      const cz = clampIndex(iz, sz);
      return srcData[cx + sx * cy + sPlane * cz];
    }
    if (ix < 0 || ix >= sx || iy < 0 || iy >= sy || iz < 0 || iz >= sz) {
      return cval;
    }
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
          const u = m00 * i + ujk;
          const v = m10 * i + vjk;
          const w = m20 * i + wjk;
          out[idx] = sampleSrc(Math.floor(u + 0.5), Math.floor(v + 0.5), Math.floor(w + 0.5));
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
        const wx0 = 1 - fx, wx1 = fx;
        const wy0 = 1 - fy, wy1 = fy;
        const wz0 = 1 - fz, wz1 = fz;

        const c00 = sampleSrc(i0, j0, k0) * wx0 + sampleSrc(i0 + 1, j0, k0) * wx1;
        const c10 = sampleSrc(i0, j0 + 1, k0) * wx0 + sampleSrc(i0 + 1, j0 + 1, k0) * wx1;
        const c01 = sampleSrc(i0, j0, k0 + 1) * wx0 + sampleSrc(i0 + 1, j0, k0 + 1) * wx1;
        const c11 = sampleSrc(i0, j0 + 1, k0 + 1) * wx0 + sampleSrc(i0 + 1, j0 + 1, k0 + 1) * wx1;

        const c0 = c00 * wy0 + c10 * wy1;
        const c1 = c01 * wy0 + c11 * wy1;
        out[idx] = c0 * wz0 + c1 * wz1;
        idx += 1;
      }
    }
  }
  return out;
}

/**
 * 1D squared Euclidean distance transform (Felzenszwalb & Huttenlocher 2012, exact O(n)).
 */
function edt1d(f, n, dOut, vBuf, zBuf) {
  let k = 0;
  vBuf[0] = 0;
  zBuf[0] = -Infinity;
  zBuf[1] = Infinity;
  for (let q = 1; q < n; q += 1) {
    let s = (f[q] + q * q - (f[vBuf[k]] + vBuf[k] * vBuf[k])) / (2 * q - 2 * vBuf[k]);
    while (k > 0 && s <= zBuf[k]) {
      k -= 1;
      s = (f[q] + q * q - (f[vBuf[k]] + vBuf[k] * vBuf[k])) / (2 * q - 2 * vBuf[k]);
    }
    k += 1;
    vBuf[k] = q;
    zBuf[k] = s;
    zBuf[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q += 1) {
    while (zBuf[k + 1] < q) k += 1;
    const diff = q - vBuf[k];
    dOut[q] = diff * diff + f[vBuf[k]];
  }
}

/**
 * Exact 3D Euclidean distance transform matching scipy.ndimage.distance_transform_edt(outsideMask).
 * Input: truthy = outside (distance > 0), falsy = inside (distance = 0).
 */
export function euclideanDistanceTransform3D(outsideMask, dims) {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const plane = nx * ny;
  const INF = 1e20;
  const distSq = new Float64Array(n);
  for (let i = 0; i < n; i += 1) distSq[i] = outsideMask[i] ? INF : 0;

  const maxLen = Math.max(nx, ny, nz);
  const lineIn = new Float64Array(maxLen);
  const lineOut = new Float64Array(maxLen);
  const vBuf = new Int32Array(maxLen);
  const zBuf = new Float64Array(maxLen + 1);

  // Pass 1: along X
  for (let k = 0; k < nz; k += 1) {
    for (let j = 0; j < ny; j += 1) {
      const base = j * nx + k * plane;
      for (let i = 0; i < nx; i += 1) lineIn[i] = distSq[base + i];
      edt1d(lineIn, nx, lineOut, vBuf, zBuf);
      for (let i = 0; i < nx; i += 1) distSq[base + i] = lineOut[i];
    }
  }
  // Pass 2: along Y
  for (let k = 0; k < nz; k += 1) {
    for (let i = 0; i < nx; i += 1) {
      const base = i + k * plane;
      for (let j = 0; j < ny; j += 1) lineIn[j] = distSq[base + j * nx];
      edt1d(lineIn, ny, lineOut, vBuf, zBuf);
      for (let j = 0; j < ny; j += 1) distSq[base + j * nx] = lineOut[j];
    }
  }
  // Pass 3: along Z
  for (let j = 0; j < ny; j += 1) {
    for (let i = 0; i < nx; i += 1) {
      const base = i + j * nx;
      for (let k = 0; k < nz; k += 1) lineIn[k] = distSq[base + k * plane];
      edt1d(lineIn, nz, lineOut, vBuf, zBuf);
      for (let k = 0; k < nz; k += 1) distSq[base + k * plane] = Math.sqrt(Math.max(0, lineOut[k]));
    }
  }
  return distSq;
}

function buildKernelOffsets(shape, size) {
  const radius = (size - 1) >> 1;
  const offsets = [];
  if (shape === "sphere") {
    for (let dz = -radius; dz <= radius; dz += 1) {
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) <= radius) {
            offsets.push([dx, dy, dz]);
          }
        }
      }
    }
    return offsets;
  }
  if (shape === "cube") {
    for (let dz = -radius; dz <= radius; dz += 1) {
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          offsets.push([dx, dy, dz]);
        }
      }
    }
    return offsets;
  }
  if (shape === "cross") {
    offsets.push([0, 0, 0]);
    for (let d = -radius; d <= radius; d += 1) {
      if (d === 0) continue;
      offsets.push([d, 0, 0], [0, d, 0], [0, 0, d]);
    }
    return offsets;
  }
  throw new Error(`Unsupported mask dilation kernel '${shape}'. Expected 'sphere', 'cube', 'cross', or 'None'.`);
}

export function modifyBinaryMask(mask, dims, shape = "sphere", size = 3, operation = "dilate") {
  if (shape === "None" || size <= 1) {
    const out = new Uint8Array(mask.length);
    for (let i = 0; i < mask.length; i += 1) out[i] = mask[i] !== 0 ? 1 : 0;
    return out;
  }
  if (!Number.isInteger(size) || size % 2 === 0 || size < 3) {
    throw new Error(`Mask dilation kernel size must be an odd integer >= 3 (or 1 to disable); received ${size}.`);
  }
  const [nx, ny, nz] = dims;
  const plane = nx * ny;
  const out = new Uint8Array(nx * ny * nz);
  const offsets = buildKernelOffsets(shape, size);

  if (operation === "dilate") {
    for (let k = 0; k < nz; k += 1) {
      for (let j = 0; j < ny; j += 1) {
        const rowBase = j * nx + k * plane;
        for (let i = 0; i < nx; i += 1) {
          if (mask[rowBase + i] === 0) continue;
          for (let o = 0; o < offsets.length; o += 1) {
            const ni = i + offsets[o][0];
            const nj = j + offsets[o][1];
            const nk = k + offsets[o][2];
            if (ni >= 0 && ni < nx && nj >= 0 && nj < ny && nk >= 0 && nk < nz) {
              out[ni + nj * nx + nk * plane] = 1;
            }
          }
        }
      }
    }
    return out;
  }

  if (operation === "erode") {
    for (let k = 0; k < nz; k += 1) {
      for (let j = 0; j < ny; j += 1) {
        const rowBase = j * nx + k * plane;
        for (let i = 0; i < nx; i += 1) {
          let keep = 1;
          for (let o = 0; o < offsets.length; o += 1) {
            const ni = i + offsets[o][0];
            const nj = j + offsets[o][1];
            const nk = k + offsets[o][2];
            if (ni < 0 || ni >= nx || nj < 0 || nj >= ny || nk < 0 || nk >= nz || mask[ni + nj * nx + nk * plane] === 0) {
              keep = 0;
              break;
            }
          }
          out[rowBase + i] = keep;
        }
      }
    }
    return out;
  }

  throw new Error(`Unsupported mask operation '${operation}'. Expected 'dilate' or 'erode'.`);
}

function isBinaryMask(mask) {
  // Matches upstream mask_utils.py: np.array_equal(np.unique(mask), [0, 1])
  // (all-ones floating-point masks have unique [1] and follow the soft-mask branch).
  let hasZero = false;
  let hasOne = false;
  for (let i = 0; i < mask.length; i += 1) {
    const v = mask[i];
    if (v === 0) hasZero = true;
    else if (v === 1) hasOne = true;
    else return false;
  }
  return hasZero && hasOne;
}

/**
 * Port of shimmingtoolbox.masking.mask_utils.resample_mask for a slice group.
 * Expects maskData on target geometry (maskDims, maskAffine), resamples onto fmapDims/fmapAffine,
 * applies binary morphological dilation or exact 3D Euclidean-distance soft-mask dilation,
 * and intersects with fullMaskOnFmap.
 */
export function resampleMaskForSlices({
  maskData,
  maskDims,
  maskAffine,
  fmapDims,
  fmapAffine,
  fullMaskOnFmap,
  fromSlices,
  dilationKernel = "sphere",
  dilationSize = 3,
}) {
  const [mx, my, mz] = maskDims;
  const mPlane = mx * my;
  const slicedMask = new Float64Array(mx * my * mz);
  for (const s of fromSlices) {
    if (s < 0 || s >= mz) continue;
    const base = s * mPlane;
    for (let p = 0; p < mPlane; p += 1) {
      slicedMask[base + p] = maskData[base + p];
    }
  }

  const resampledRaw = resampleVolume(slicedMask, maskDims, maskAffine, fmapDims, fmapAffine, {
    order: 1,
    mode: "grid-constant",
    cval: 0,
  });

  const binary = isBinaryMask(maskData);
  const nFmap = fmapDims[0] * fmapDims[1] * fmapDims[2];
  let dilated;

  if (dilationKernel === "None" || dilationSize <= 1) {
    dilated = Float64Array.from(resampledRaw);
  } else if (binary) {
    const dilU8 = modifyBinaryMask(resampledRaw, fmapDims, dilationKernel, dilationSize, "dilate");
    dilated = new Float64Array(nFmap);
    for (let i = 0; i < nFmap; i += 1) dilated[i] = dilU8[i];
  } else {
    // Soft mask dilation via exact 3D Euclidean distance transform matching mask_utils.py
    let minNonzero = Infinity;
    const outside = new Uint8Array(nFmap);
    for (let i = 0; i < nFmap; i += 1) {
      const v = resampledRaw[i];
      if (v !== 0) {
        if (v < minNonzero) minNonzero = v;
      } else {
        outside[i] = 1;
      }
    }
    const fillVal = Number.isFinite(minNonzero) ? minNonzero : 0;
    const dist = euclideanDistanceTransform3D(outside, fmapDims);
    const radius = Math.floor(dilationSize / 2);
    dilated = new Float64Array(nFmap);
    for (let i = 0; i < nFmap; i += 1) {
      const v = resampledRaw[i];
      if (v !== 0) {
        dilated[i] = Math.min(1, Math.max(0, v));
      } else if (dist[i] > 0 && dist[i] <= radius) {
        dilated[i] = Math.min(1, Math.max(0, fillVal));
      }
    }
  }

  const isDilating = dilationKernel !== "None" && dilationSize > 1;
  const maskDilated = new Float64Array(nFmap);
  const maskResampled = new Float64Array(nFmap);
  for (let i = 0; i < nFmap; i += 1) {
    if (fullMaskOnFmap[i] !== 0) {
      maskDilated[i] = dilated[i];
      // Match upstream mask_utils.py:
      // - Binary dilation: mask_dilated is bool, so mask_in_roi casts nonzero resampledRaw to 1
      // - Soft/all-ones dilation: upstream mutates nii_mask_target's cached array in place with fillVal
      // - No dilation: fractional resampledRaw is preserved verbatim
      if (isDilating) {
        maskResampled[i] = binary ? (resampledRaw[i] !== 0 ? 1 : 0) : dilated[i];
      } else {
        maskResampled[i] = resampledRaw[i];
      }
    }
  }
  return { maskResampled, maskDilated };
}

function assertExactSlicePartition(slices, nSlices) {
  const seen = new Uint8Array(nSlices);
  let total = 0;
  for (const grp of slices) {
    for (const s of grp) {
      if (!Number.isInteger(s) || s < 0 || s >= nSlices) {
        throw new Error(`Invalid slice index ${s} in slice partition for nSlices=${nSlices}.`);
      }
      if (seen[s]) {
        throw new Error(`Duplicate slice index ${s} in slice partition.`);
      }
      seen[s] = 1;
      total += 1;
    }
  }
  if (total !== nSlices) {
    throw new Error(`Slice partition covers ${total} of ${nSlices} slices.`);
  }
}

/**
 * Define slice groups for static ('volume'), dynamic SMS ('ascending', 'descending', 'interleaved'),
 * and explicit contiguous slab ('slabwise') shimming.
 * Guarantees every slice 0..nSlices-1 appears in exactly one group.
 */
export function defineSlices(nSlices, factor = 1, method = "ascending") {
  if (!Number.isInteger(nSlices) || nSlices <= 0) {
    throw new Error("Number of slices must be a positive integer.");
  }
  if (method === "volume") {
    return [Array.from({ length: nSlices }, (_, i) => i)];
  }
  if (!Number.isInteger(factor) || factor < 1) {
    throw new Error(`Slice factor must be a positive integer; received ${factor}.`);
  }

  if (method === "slabwise") {
    const groups = [];
    for (let start = 0; start < nSlices; start += factor) {
      const end = Math.min(nSlices, start + factor);
      const grp = [];
      for (let s = start; s < end; s += 1) grp.push(s);
      groups.push(grp);
    }
    assertExactSlicePartition(groups, nSlices);
    return groups;
  }

  if (nSlices % factor !== 0) {
    throw new Error(
      `Slice mode '${method}' with SMS slice factor ${factor} requires the number of target slices (${nSlices}) to be divisible by ${factor}. Use 'slabwise' mode for non-divisible contiguous slabs.`
    );
  }

  const nShims = Math.floor(nSlices / factor);
  const slices = [];

  if (method === "interleaved") {
    const start1 = nShims % 2 === 0 ? 1 : 0;
    const start2 = nShims % 2 === 0 ? 0 : 1;
    const range1 = [];
    const range2 = [];
    for (let s = start1; s < nShims; s += 2) range1.push(s);
    for (let s = start2; s < nShims; s += 2) range2.push(s);

    if (factor === 1) {
      for (const s of range1) slices.push([s]);
      for (const s of range2) slices.push([s]);
    } else {
      const special = Array.from({ length: factor }, (_, i) => i * nShims);
      if (nShims % 2 !== 0 || nShims < 4) {
        for (const s of range1) slices.push(special.map((off) => s + off));
        for (const s of range2) slices.push(special.map((off) => s + off));
      } else {
        // Siemens syngo MR E11 even-nShims SMS reordering (preserving all nShims groups without dropping any)
        const replaceIndex = Math.floor(nShims / 4);
        const order1 = [...range1.slice(0, replaceIndex), range1[range1.length - 1], ...range1.slice(replaceIndex, -1)];
        const order2 = [...range2.slice(1, replaceIndex + 1), range2[0], ...range2.slice(replaceIndex + 1)];
        for (const s of order1) slices.push(special.map((off) => s + off));
        for (const s of order2) slices.push(special.map((off) => s + off));
      }
    }
    assertExactSlicePartition(slices, nSlices);
    return slices;
  }

  if (method === "ascending") {
    for (let iShim = 0; iShim < nShims; iShim += 1) {
      const grp = [];
      for (let s = iShim; s < nShims * factor; s += nShims) grp.push(s);
      slices.push(grp);
    }
    assertExactSlicePartition(slices, nSlices);
    return slices;
  }

  if (method === "descending") {
    for (let iShim = 0; iShim < nShims; iShim += 1) {
      const grp = [];
      for (let s = nShims - iShim - 1; s < nSlices; s += nShims) grp.push(s);
      slices.push(grp);
    }
    assertExactSlicePartition(slices, nSlices);
    return slices;
  }

  throw new Error(`Unsupported slice mode '${method}'. Expected 'volume', 'ascending', 'descending', 'interleaved', or 'slabwise'.`);
}
