// Spatial geometry, affine resampling, 3D Euclidean distance transform, morphological masks,
// thin-volume extension, and slice grouping.
// Ported from Shimming Toolbox (v1.5.0, GPL-3.0-only):
//   - shimmingtoolbox/coils/coordinates.py
//   - shimmingtoolbox/masking/mask_utils.py
//   - shimmingtoolbox/shim/sequencer.py (define_slices, extend_fmap_to_kernel_size)
import { invertAffine4x4 as invertAffineCore, multiplyAffine4x4 } from '@neurodesk/nifti-io/affine';
import { resampleAffineVolume } from '@neurodesk/image-ops/resample';
import { euclideanDistanceTransform3D as edt3dCore } from '@neurodesk/image-ops/edt';
import { modifyBinaryMask } from '@neurodesk/image-ops/morphology';

export { modifyBinaryMask, multiplyAffine4x4 };

export function invertAffine4x4(m) {
  const inv = invertAffineCore(m);
  if (!inv) {
    throw new Error("Singular affine transform cannot be inverted.");
  }
  return inv;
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
  if (gridsMatch(srcDims, srcAffine, dstDims, dstAffine, 1e-6)) {
    return Float64Array.from(srcData);
  }
  return resampleAffineVolume(srcData, srcDims, srcAffine, dstDims, dstAffine, {
    order,
    mode,
    cval,
    OutputCtor: Float64Array,
  });
}

/**
 * Exact 3D Euclidean distance transform matching scipy.ndimage.distance_transform_edt(outsideMask).
 * Input: truthy = outside (distance > 0), falsy = inside (distance = 0).
 */
export function euclideanDistanceTransform3D(outsideMask, dims) {
  return edt3dCore(outsideMask, dims, [1, 1, 1], { float32: false, seedIsZero: false });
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
