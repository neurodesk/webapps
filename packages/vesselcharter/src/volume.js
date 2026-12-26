// Bounded 3D binary NIfTI mask I/O, spatial-affine validation, typed-array
// 6-connected interior hole filling, and sparse 26-connected component filtering.
import {
  parseNiftiVolumeHeader,
} from '@neurodesk/webapp-components/file-io/nifti-volume';

function isGzipBytes(bytes) {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export const MAX_VOXELS = 64 * 1024 * 1024; // 2^26 voxels (512 x 512 x 256)
export const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_AFFINE_SHEAR_COS = 0.05;
// Multi-label vessel atlases (e.g. 2-class artery/vein, 13-class TopCoW Circle
// of Willis) use small sets of whole-number class IDs, whereas anatomical scans
// (e.g. TOF angiogram crops with ~693 distinct positive values) and continuous
// probability/resampled images exceed this cap or contain non-integer values.
const MAX_INTEGER_LABEL_VALUES = 32;
const GREYSCALE_INPUT_ERROR =
  'Input appears to be a greyscale image rather than a binary vessel mask (too many or non-integer positive intensities found). Pass a binary or integer-label vessel mask or set a mask threshold explicitly (--mask-threshold in the CLI).';

function toUint8(bufferLike) {
  if (bufferLike instanceof Uint8Array) {
    return bufferLike;
  }
  if (ArrayBuffer.isView(bufferLike)) {
    return new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);
  }
  if (bufferLike instanceof ArrayBuffer) {
    return new Uint8Array(bufferLike);
  }
  throw new TypeError('Expected an ArrayBuffer or TypedArray for NIfTI input.');
}

/**
 * Decompresses gzipped bytes with an explicit upper bound on decoded byte length.
 * Works identically in modern browsers and Node >= 22 via DecompressionStream.
 */
export async function gunzipBytes(bytes, maxOutputBytes = MAX_DECOMPRESSED_BYTES) {
  const input = toUint8(bytes);
  if (!isGzipBytes(input)) {
    return input;
  }
  const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxOutputBytes) {
        await reader.cancel();
        throw new Error(`Decompressed NIfTI exceeds the ${Math.round(maxOutputBytes / (1024 * 1024))} MiB limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Compresses bytes to gzip using CompressionStream (browser and Node >= 22).
 */
export async function gzipBytes(bytes) {
  const input = toUint8(bytes);
  const stream = new Blob([input]).stream().pipeThrough(new CompressionStream('gzip'));
  const response = new Response(stream);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Returns the spatial scale factor to convert NIfTI header coordinates to mm.
 */
export function spatialUnitsToMm(xyztUnits) {
  const code = (xyztUnits ?? 0) & 0x07;
  if (code === 1) {
    return { scale: 1000, unitName: 'm', assumedMm: false };
  }
  if (code === 2) {
    return { scale: 1, unitName: 'mm', assumedMm: false };
  }
  if (code === 3) {
    return { scale: 0.001, unitName: 'um', assumedMm: false };
  }
  return { scale: 1, unitName: 'unknown', assumedMm: true };
}

/**
 * Validates the 4x4 affine matrix and derives physical voxel spacings in mm,
 * orthogonality checks, and voxel volume in mm^3.
 *
 * When `alreadyInMm` is true (as returned by `parseNiftiVolumeHeader`, which
 * already multiplies the header affine by the spatial xyzt_units factor),
 * `affine` is kept in mm without double-scaling and `rawAffine` recovers the
 * native header-unit affine.
 */
export function inspectAffine(affine, xyztUnits, { alreadyInMm = false } = {}) {
  const { scale, unitName, assumedMm } = spatialUnitsToMm(xyztUnits);
  const scaledAffine = alreadyInMm
    ? affine.map((row) => [...row])
    : affine.map((row, r) => (r < 3 ? row.map((v) => v * scale) : [...row]));
  const rawAffine = alreadyInMm
    ? affine.map((row, r) => (r < 3 ? row.map((v) => v / scale) : [...row]))
    : affine.map((row) => [...row]);
  const cols = [0, 1, 2].map((c) => [
    scaledAffine[0][c],
    scaledAffine[1][c],
    scaledAffine[2][c],
  ]);
  const spacing = cols.map((col) => Math.hypot(col[0], col[1], col[2]));
  for (let axis = 0; axis < 3; axis += 1) {
    if (!Number.isFinite(spacing[axis]) || spacing[axis] <= 0) {
      throw new Error(`Invalid NIfTI voxel spacing on axis ${axis}: ${spacing[axis]}.`);
    }
  }
  const det =
    cols[0][0] * (cols[1][1] * cols[2][2] - cols[1][2] * cols[2][1]) -
    cols[1][0] * (cols[0][1] * cols[2][2] - cols[0][2] * cols[2][1]) +
    cols[2][0] * (cols[0][1] * cols[1][2] - cols[0][2] * cols[1][1]);
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) {
    throw new Error('NIfTI affine matrix is singular; physical vessel measurements require a valid 3D transform.');
  }
  let maxShearCos = 0;
  for (let a = 0; a < 3; a += 1) {
    for (let b = a + 1; b < 3; b += 1) {
      const dot = cols[a][0] * cols[b][0] + cols[a][1] * cols[b][1] + cols[a][2] * cols[b][2];
      const cos = Math.abs(dot) / (spacing[a] * spacing[b]);
      if (cos > maxShearCos) {
        maxShearCos = cos;
      }
      if (cos > MAX_AFFINE_SHEAR_COS) {
        throw new Error(
          `NIfTI affine has material shear (cos=${cos.toFixed(3)} between axes ${a} and ${b}); resample onto an orthogonal grid first.`,
        );
      }
    }
  }
  const minSpacing = Math.min(spacing[0], spacing[1], spacing[2]);
  const maxSpacing = Math.max(spacing[0], spacing[1], spacing[2]);
  return {
    affine: scaledAffine,
    rawAffine,
    spacing,
    voxelVolumeMm3: Math.abs(det),
    anisotropyRatio: maxSpacing / minSpacing,
    maxShearCos,
    unitName,
    unitScaleToMm: scale,
    assumedMm,
  };
}

export function voxelToWorld(affine, x, y, z) {
  return [
    affine[0][0] * x + affine[0][1] * y + affine[0][2] * z + affine[0][3],
    affine[1][0] * x + affine[1][1] * y + affine[1][2] * z + affine[1][3],
    affine[2][0] * x + affine[2][1] * y + affine[2][2] * z + affine[2][3],
  ];
}

function decodeMaskVoxels(bytes, header, threshold, requireBinary = false) {
  const [nx, ny, nz] = [header.dims[1], header.dims[2], header.dims[3]];
  const total = nx * ny * nz;
  const bytesPerVoxel = header.bitpix / 8;
  const offset = Math.trunc(header.voxOffset);
  if (!Number.isInteger(bytesPerVoxel) || bytesPerVoxel <= 0) {
    throw new Error(`Unsupported NIfTI bitpix=${header.bitpix}.`);
  }
  if (offset < 0 || offset + total * bytesPerVoxel > bytes.byteLength) {
    throw new Error('NIfTI file is truncated before the end of the 3D voxel payload.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, total * bytesPerVoxel);
  const le = header.littleEndian;
  const slope = Number.isFinite(header.sclSlope) && header.sclSlope !== 0 ? header.sclSlope : 1;
  const inter = Number.isFinite(header.sclSlope) && header.sclSlope !== 0 && Number.isFinite(header.sclInter)
    ? header.sclInter
    : 0;
  const mask = new Uint8Array(total);
  let foregroundCount = 0;

  if (header.datatype === 2 && slope === 1 && inter === 0) {
    const raw = bytes.subarray(offset, offset + total);
    const seen = requireBinary ? new Uint8Array(256) : null;
    let distinctLabelCount = 0;
    for (let i = 0; i < total; i += 1) {
      const val = raw[i];
      if (requireBinary && val > 0 && seen[val] === 0) {
        seen[val] = 1;
        distinctLabelCount += 1;
        if (distinctLabelCount > MAX_INTEGER_LABEL_VALUES) {
          throw new Error(GREYSCALE_INPUT_ERROR);
        }
      }
      if (val > threshold) {
        mask[i] = 1;
        foregroundCount += 1;
      }
    }
    return { mask, foregroundCount, distinctLabelCount };
  }

  let readValue;
  switch (header.datatype) {
    case 2:
      readValue = (i) => view.getUint8(i);
      break;
    case 4:
      readValue = (i) => view.getInt16(i * 2, le);
      break;
    case 8:
      readValue = (i) => view.getInt32(i * 4, le);
      break;
    case 16:
      readValue = (i) => view.getFloat32(i * 4, le);
      break;
    case 64:
      readValue = (i) => view.getFloat64(i * 8, le);
      break;
    case 256:
      readValue = (i) => view.getInt8(i);
      break;
    case 512:
      readValue = (i) => view.getUint16(i * 2, le);
      break;
    case 768:
      readValue = (i) => view.getUint32(i * 4, le);
      break;
    default:
      throw new Error(`Unsupported NIfTI datatype=${header.datatype} for binary mask input.`);
  }

  const checkFinite = header.datatype === 16 || header.datatype === 64;
  const distinctPositive = requireBinary ? new Set() : null;
  let hasNonIntegerPositive = false;
  for (let i = 0; i < total; i += 1) {
    const rawVal = readValue(i);
    if (checkFinite && !Number.isFinite(rawVal)) {
      throw new Error('Input NIfTI mask contains NaN or Infinity values.');
    }
    const scaled = rawVal * slope + inter;
    if (requireBinary && scaled > 0) {
      if (!distinctPositive.has(scaled)) {
        if (!Number.isInteger(scaled)) {
          hasNonIntegerPositive = true;
        }
        distinctPositive.add(scaled);
        if (
          distinctPositive.size > MAX_INTEGER_LABEL_VALUES ||
          (distinctPositive.size > 1 && hasNonIntegerPositive)
        ) {
          throw new Error(GREYSCALE_INPUT_ERROR);
        }
      }
    }
    if (scaled > threshold) {
      mask[i] = 1;
      foregroundCount += 1;
    }
  }
  return {
    mask,
    foregroundCount,
    distinctLabelCount: distinctPositive ? distinctPositive.size : 0,
  };
}

/**
 * Reads a 3D (or singleton 4D) NIfTI-1/2 binary mask directly into a Uint8Array
 * without allocating an intermediate Float32Array.
 */
export async function readBinaryMaskNifti(
  bufferLike,
  {
    threshold = 0,
    requireBinary = false,
    maxVoxels = MAX_VOXELS,
    maxDecompressedBytes = MAX_DECOMPRESSED_BYTES,
  } = {},
) {
  const bytes = await gunzipBytes(bufferLike, maxDecompressedBytes);
  const header = parseNiftiVolumeHeader(bytes);
  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 3 || ndim > 7) {
    throw new Error(`Unsupported NIfTI dimensionality dim[0]=${ndim}; expected a 3D volume.`);
  }
  if (header.dims.slice(4, ndim + 1).some((d) => d > 1)) {
    throw new Error('VesselCharter expects a single 3D mask volume, not a multi-frame 4D series.');
  }
  const dims = [header.dims[1], header.dims[2], header.dims[3]];
  if (dims.some((d) => !Number.isInteger(d) || d <= 0)) {
    throw new Error(`Invalid NIfTI dimensions: ${dims.join('x')}.`);
  }
  const totalVoxels = dims[0] * dims[1] * dims[2];
  if (totalVoxels > maxVoxels) {
    throw new Error(
      `Volume has ${totalVoxels.toLocaleString()} voxels, exceeding the ${maxVoxels.toLocaleString()}-voxel limit.`,
    );
  }
  // parseNiftiVolumeHeader has already scaled header.affine to mm using xyztUnits.
  const spatial = inspectAffine(header.affine, header.xyztUnits, { alreadyInMm: true });
  const { mask, foregroundCount, distinctLabelCount } = decodeMaskVoxels(
    bytes,
    header,
    threshold,
    requireBinary,
  );
  return {
    mask,
    dims,
    foregroundCount,
    distinctLabelCount,
    header,
    spatial,
  };
}

/**
 * Verifies that an optional ROI / brain mask matches the vessel mask grid and affine.
 */
export function assertMatchingGrid(vesselVol, roiVol, label = 'Brain/ROI mask') {
  for (let i = 0; i < 3; i += 1) {
    if (vesselVol.dims[i] !== roiVol.dims[i]) {
      throw new Error(
        `${label} dimensions (${roiVol.dims.join('x')}) do not match vessel mask (${vesselVol.dims.join('x')}).`,
      );
    }
  }
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      const diff = Math.abs(vesselVol.spatial.affine[r][c] - roiVol.spatial.affine[r][c]);
      if (diff > 1e-2) {
        throw new Error(`${label} affine does not match the vessel mask spatial grid (max diff ${diff.toFixed(4)} mm).`);
      }
    }
  }
}

/**
 * Computes the tight foreground bounding box and counts voxels touching FOV faces.
 */
export function computeForegroundBBox(mask, dims) {
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  let minX = nx;
  let minY = ny;
  let minZ = nz;
  let maxX = -1;
  let maxY = -1;
  let maxZ = -1;
  let count = 0;
  let touchesFovCount = 0;

  for (let z = 0; z < nz; z += 1) {
    const zBase = z * slice;
    const zEdge = z === 0 || z === nz - 1;
    for (let y = 0; y < ny; y += 1) {
      const yBase = zBase + y * nx;
      const yzEdge = zEdge || y === 0 || y === ny - 1;
      for (let x = 0; x < nx; x += 1) {
        if (!mask[yBase + x]) {
          continue;
        }
        count += 1;
        if (yzEdge || x === 0 || x === nx - 1) {
          touchesFovCount += 1;
        }
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  }

  if (count === 0) {
    return null;
  }
  return {
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    count,
    touchesFovCount,
  };
}

/**
 * Extracts the foreground bounding box with a zero-padded border of `pad` voxels.
 */
export function cropMaskWithPad(mask, dims, bbox, pad = 1) {
  const [nx, ny] = dims;
  const slice = nx * ny;
  const cx = bbox.maxX - bbox.minX + 1 + 2 * pad;
  const cy = bbox.maxY - bbox.minY + 1 + 2 * pad;
  const cz = bbox.maxZ - bbox.minZ + 1 + 2 * pad;
  const cSlice = cx * cy;
  const cropped = new Uint8Array(cx * cy * cz);
  const ox = bbox.minX - pad;
  const oy = bbox.minY - pad;
  const oz = bbox.minZ - pad;

  for (let z = bbox.minZ; z <= bbox.maxZ; z += 1) {
    const srcZ = z * slice;
    const dstZ = (z - oz) * cSlice;
    for (let y = bbox.minY; y <= bbox.maxY; y += 1) {
      const srcRow = srcZ + y * nx + bbox.minX;
      const dstRow = dstZ + (y - oy) * cx + pad;
      const width = bbox.maxX - bbox.minX + 1;
      cropped.set(mask.subarray(srcRow, srcRow + width), dstRow);
    }
  }

  return {
    mask: cropped,
    dims: [cx, cy, cz],
    offset: [ox, oy, oz],
  };
}

const AXIS_PERMUTATIONS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

/**
 * Reorients a cropped binary mask into the closest canonical RAS+ voxel axis order
 * so directional algorithms (Lee94 thinning, graph tracing) are exactly invariant
 * to input storage permutations and axis flips while output volumes map cleanly back
 * onto the original input grid.
 */
export function reorientCropToCanonicalRas(mask, cropDims, cropOffset, originalDims, spatial) {
  const { affine, spacing } = spatial;

  // Choose the signed axis permutation closest to RAS+. When two permutations tie
  // (e.g. an exact 45° rotation in XY), break ties using the signed world-space unit
  // vectors of the candidate canonical axes (purely physical, independent of storage order).
  const candidateSign = (srcAxis, worldRow) => {
    const primary = affine[worldRow][srcAxis];
    if (Math.abs(primary) > 1e-12) {
      return primary > 0 ? 1 : -1;
    }
    for (let r = 0; r < 3; r += 1) {
      if (Math.abs(affine[r][srcAxis]) > 1e-12) {
        return affine[r][srcAxis] > 0 ? 1 : -1;
      }
    }
    return 1;
  };

  const ORIENT_TIE_TOL = 1e-6;
  const candidates = [];
  let maxScore = -Infinity;

  for (let p = 0; p < AXIS_PERMUTATIONS.length; p += 1) {
    const perm = AXIS_PERMUTATIONS[p];
    const signCand = [
      candidateSign(perm[0], 0),
      candidateSign(perm[1], 1),
      candidateSign(perm[2], 2),
    ];
    const score =
      Math.abs(affine[0][perm[0]]) / spacing[perm[0]] +
      Math.abs(affine[1][perm[1]]) / spacing[perm[1]] +
      Math.abs(affine[2][perm[2]]) / spacing[perm[2]];
    const key = [];
    for (let w = 0; w < 3; w += 1) {
      const src = perm[w];
      const invS = signCand[w] / spacing[src];
      key.push(affine[0][src] * invS, affine[1][src] * invS, affine[2][src] * invS);
    }
    if (score > maxScore) {
      maxScore = score;
    }
    candidates.push({ perm, signCand, score, key });
  }

  let best = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (cand.score < maxScore - ORIENT_TIE_TOL) {
      continue;
    }
    if (!best) {
      best = cand;
      continue;
    }
    for (let k = 0; k < cand.key.length; k += 1) {
      if (Math.abs(cand.key[k] - best.key[k]) > ORIENT_TIE_TOL) {
        if (cand.key[k] > best.key[k]) {
          best = cand;
        }
        break;
      }
    }
  }

  const bestPerm = best.perm;
  const sign = best.signCand;
  const isIdentity =
    bestPerm[0] === 0 &&
    bestPerm[1] === 1 &&
    bestPerm[2] === 2 &&
    sign[0] === 1 &&
    sign[1] === 1 &&
    sign[2] === 1;

  const canonDims = [cropDims[bestPerm[0]], cropDims[bestPerm[1]], cropDims[bestPerm[2]]];
  const canonOrigDims = [
    originalDims[bestPerm[0]],
    originalDims[bestPerm[1]],
    originalDims[bestPerm[2]],
  ];
  const canonSpacing = [spacing[bestPerm[0]], spacing[bestPerm[1]], spacing[bestPerm[2]]];
  const canonCropOffset = [0, 1, 2].map((w) => {
    const src = bestPerm[w];
    return sign[w] === 1
      ? cropOffset[src]
      : originalDims[src] - cropOffset[src] - cropDims[src];
  });

  const canonAffine = [
    [0, 0, 0, affine[0][3]],
    [0, 0, 0, affine[1][3]],
    [0, 0, 0, affine[2][3]],
    [0, 0, 0, 1],
  ];
  for (let w = 0; w < 3; w += 1) {
    const src = bestPerm[w];
    const s = sign[w];
    for (let r = 0; r < 3; r += 1) {
      canonAffine[r][w] = s * affine[r][src];
      if (s === -1) {
        canonAffine[r][3] += (originalDims[src] - 1) * affine[r][src];
      }
    }
  }

  const canonSpatial = {
    ...spatial,
    affine: canonAffine,
    spacing: canonSpacing,
  };

  const toOrigGrid = (cx, cy, cz) => {
    const c = [cx, cy, cz];
    const out = [0, 0, 0];
    for (let w = 0; w < 3; w += 1) {
      const src = bestPerm[w];
      out[src] =
        sign[w] === 1
          ? cropOffset[src] + c[w]
          : cropOffset[src] + cropDims[src] - 1 - c[w];
    }
    return out;
  };

  if (isIdentity) {
    return {
      mask,
      dims: canonDims,
      cropOffset: canonCropOffset,
      originalDims: canonOrigDims,
      spatial: canonSpatial,
      perm: bestPerm,
      sign,
      isIdentity: true,
      toOrigGrid,
    };
  }

  const [sxN, syN] = cropDims;
  const srcSlice = sxN * syN;
  const [dxN, dyN, dzN] = canonDims;
  const dstSlice = dxN * dyN;
  const reoriented = new Uint8Array(dxN * dyN * dzN);
  const srcStrides = [1, sxN, srcSlice];
  const step0 = sign[0] * srcStrides[bestPerm[0]];
  const step1 = sign[1] * srcStrides[bestPerm[1]];
  const step2 = sign[2] * srcStrides[bestPerm[2]];
  const baseOffset =
    (sign[0] === -1 ? (cropDims[bestPerm[0]] - 1) * srcStrides[bestPerm[0]] : 0) +
    (sign[1] === -1 ? (cropDims[bestPerm[1]] - 1) * srcStrides[bestPerm[1]] : 0) +
    (sign[2] === -1 ? (cropDims[bestPerm[2]] - 1) * srcStrides[bestPerm[2]] : 0);

  for (let z = 0; z < dzN; z += 1) {
    const dstZ = z * dstSlice;
    const srcZ = baseOffset + z * step2;
    for (let y = 0; y < dyN; y += 1) {
      const dstRow = dstZ + y * dxN;
      let srcIdx = srcZ + y * step1;
      for (let x = 0; x < dxN; x += 1) {
        reoriented[dstRow + x] = mask[srcIdx];
        srcIdx += step0;
      }
    }
  }

  return {
    mask: reoriented,
    dims: canonDims,
    cropOffset: canonCropOffset,
    originalDims: canonOrigDims,
    spatial: canonSpatial,
    perm: bestPerm,
    sign,
    isIdentity: false,
    toOrigGrid,
  };
}

/**
 * Fills 6-connected interior background cavities using an in-place state byte array
 * and a dynamically growing power-of-2 ring buffer (avoiding a full-volume Int32Array
 * queue allocation on large whole-brain masks).
 */
export function fillInteriorHoles3D(mask, dims) {
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  const total = slice * nz;
  // state: 0 = unvisited background, 1 = foreground, 2 = outside-reachable background.
  const state = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    if (mask[i]) {
      state[i] = 1;
    }
  }

  let cap = 1024;
  const initialTarget = Math.min(total, 65536);
  while (cap < initialTarget) {
    cap <<= 1;
  }
  let queue = new Int32Array(cap);
  let maskBit = cap - 1;
  let head = 0;
  let tail = 0;
  let count = 0;

  const grow = () => {
    const nextCap = cap << 1;
    const next = new Int32Array(nextCap);
    for (let i = 0; i < count; i += 1) {
      next[i] = queue[(head + i) & maskBit];
    }
    queue = next;
    cap = nextCap;
    maskBit = cap - 1;
    head = 0;
    tail = count;
  };

  const enqueue = (idx) => {
    if (state[idx] === 0) {
      state[idx] = 2;
      if (count === cap) {
        grow();
      }
      queue[tail] = idx;
      tail = (tail + 1) & maskBit;
      count += 1;
    }
  };

  for (let z = 0; z < nz; z += 1) {
    const zBase = z * slice;
    for (let y = 0; y < ny; y += 1) {
      enqueue(zBase + y * nx);
      enqueue(zBase + y * nx + (nx - 1));
    }
    for (let x = 0; x < nx; x += 1) {
      enqueue(zBase + x);
      enqueue(zBase + (ny - 1) * nx + x);
    }
  }
  for (let y = 0; y < ny; y += 1) {
    const row = y * nx;
    for (let x = 0; x < nx; x += 1) {
      enqueue(row + x);
      enqueue((nz - 1) * slice + row + x);
    }
  }

  while (count > 0) {
    const idx = queue[head];
    head = (head + 1) & maskBit;
    count -= 1;
    const z = Math.floor(idx / slice);
    const rem = idx - z * slice;
    const y = Math.floor(rem / nx);
    const x = rem - y * nx;
    if (x > 0) enqueue(idx - 1);
    if (x < nx - 1) enqueue(idx + 1);
    if (y > 0) enqueue(idx - nx);
    if (y < ny - 1) enqueue(idx + nx);
    if (z > 0) enqueue(idx - slice);
    if (z < nz - 1) enqueue(idx + slice);
  }

  let filledVoxels = 0;
  for (let i = 0; i < total; i += 1) {
    if (state[i] === 0) {
      state[i] = 1;
      filledVoxels += 1;
    } else if (state[i] === 2) {
      state[i] = 0;
    }
  }
  return { mask: state, filledVoxels };
}

/**
 * 26-connected sparse foreground component labelling and optional minimum-size filter.
 */
export function filterConnectedComponents26(mask, dims, minComponentVoxels = 0) {
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  const total = slice * nz;
  const visited = new Uint8Array(total);

  let fgCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (mask[i]) {
      fgCount += 1;
    }
  }

  const queue = new Int32Array(fgCount);
  const kept = new Uint8Array(total);
  let inputComponentCount = 0;
  let retainedComponentCount = 0;
  let droppedComponentCount = 0;
  let droppedVoxels = 0;
  let retainedVoxels = 0;

  for (let start = 0; start < total; start += 1) {
    if (!mask[start] || visited[start]) {
      continue;
    }
    inputComponentCount += 1;
    visited[start] = 1;
    let head = 0;
    let tail = 0;
    queue[tail] = start;
    tail += 1;

    while (head < tail) {
      const idx = queue[head];
      head += 1;
      const z = Math.floor(idx / slice);
      const rem = idx - z * slice;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;

      const z0 = z > 0 ? z - 1 : 0;
      const z1 = z < nz - 1 ? z + 1 : nz - 1;
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y < ny - 1 ? y + 1 : ny - 1;
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x < nx - 1 ? x + 1 : nx - 1;

      for (let nz2 = z0; nz2 <= z1; nz2 += 1) {
        const zOff = nz2 * slice;
        for (let ny2 = y0; ny2 <= y1; ny2 += 1) {
          const yOff = zOff + ny2 * nx;
          for (let nx2 = x0; nx2 <= x1; nx2 += 1) {
            const nIdx = yOff + nx2;
            if (mask[nIdx] && !visited[nIdx]) {
              visited[nIdx] = 1;
              queue[tail] = nIdx;
              tail += 1;
            }
          }
        }
      }
    }

    if (tail >= minComponentVoxels) {
      retainedComponentCount += 1;
      retainedVoxels += tail;
      for (let k = 0; k < tail; k += 1) {
        kept[queue[k]] = 1;
      }
    } else {
      droppedComponentCount += 1;
      droppedVoxels += tail;
    }
  }

  return {
    mask: kept,
    inputComponentCount,
    retainedComponentCount,
    droppedComponentCount,
    droppedVoxels,
    retainedVoxels,
  };
}
