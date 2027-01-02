// NIfTI-1/2 PET and 3D/4D parcellation mask reader & writer built on @neurodesk/nifti-io.
import {
  SPATIAL_UNIT_MM,
  affineDeterminant3,
  inflateGzip,
  isGzipped,
  maxCornerDiscrepancyMm as maxCornerDisplacementMm,
  parseNiftiVolumeHeader,
  readNiftiVolumeAsync,
  spacingFromAffine as voxelSpacing,
  writeNiftiVolume,
} from '@neurodesk/nifti-io';

export const MAX_VOXELS = 16_000_000;
export const MAX_REGIONS = 256;
export const MAX_4D_MASK_BYTES = 256 * 1024 * 1024; // 256 MiB dense 4D mask ceiling
export const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
export const SPACING_TOLERANCE_MM = 1e-3;
export const AFFINE_TOLERANCE_MM = 1e-2;
export const SHEAR_TOLERANCE = 1e-3;
export const MASK_SUM_TOLERANCE = 1e-3;

const SCALAR_TYPES = Object.freeze({
  2: { method: 'getUint8', bytes: 1, bigint: false },
  4: { method: 'getInt16', bytes: 2, bigint: false },
  8: { method: 'getInt32', bytes: 4, bigint: false },
  16: { method: 'getFloat32', bytes: 4, bigint: false },
  64: { method: 'getFloat64', bytes: 8, bigint: false },
  256: { method: 'getInt8', bytes: 1, bigint: false },
  512: { method: 'getUint16', bytes: 2, bigint: false },
  768: { method: 'getUint32', bytes: 4, bigint: false },
  1024: { method: 'getBigInt64', bytes: 8, bigint: true },
  1280: { method: 'getBigUint64', bytes: 8, bigint: true },
});

function toUint8(bufferLike) {
  if (bufferLike instanceof Uint8Array) return bufferLike;
  if (bufferLike instanceof ArrayBuffer) return new Uint8Array(bufferLike);
  if (ArrayBuffer.isView(bufferLike)) {
    return new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);
  }
  throw new Error('Expected an ArrayBuffer or typed array.');
}

async function maybeInflate(bufferLike, { decompress = null, maxDecompressedBytes = MAX_DECOMPRESSED_BYTES } = {}) {
  const bytes = toUint8(bufferLike);
  if (!isGzipped(bytes)) return bytes;
  if (typeof decompress === 'function') {
    return toUint8(await decompress(bytes, { maxOutputLength: maxDecompressedBytes }));
  }
  try {
    return await inflateGzip(bytes, { maxOutputBytes: maxDecompressedBytes });
  } catch (error) {
    if (/exceeds the maximum allowed size/i.test(error?.message ?? '')) {
      throw new Error(`Decompressed NIfTI exceeds the ${(maxDecompressedBytes / (1024 * 1024)).toFixed(0)} MiB browser limit.`);
    }
    throw error;
  }
}

/** Extract physical voxel spacing in mm from a 4x4 affine already scaled to mm. */
export function spacingFromAffine(affine) {
  return voxelSpacing(affine);
}

function validateOrthogonalHeaderSpacing(header, label) {
  const affine = header.affine;
  const spacingMm = spacingFromAffine(affine);
  for (let a = 0; a < 3; a += 1) {
    if (!Number.isFinite(spacingMm[a]) || spacingMm[a] <= 0) {
      throw new Error(`${label} has invalid voxel spacing along axis ${a}.`);
    }
  }
  for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
    const dot = affine[0][a] * affine[0][b] + affine[1][a] * affine[1][b] + affine[2][a] * affine[2][b];
    const cos = Math.abs(dot) / (spacingMm[a] * spacingMm[b]);
    if (!Number.isFinite(cos) || cos > SHEAR_TOLERANCE) {
      throw new Error(
        `${label} has a sheared (non-orthogonal) NIfTI affine (axis cosine ${cos.toFixed(4)} > ${SHEAR_TOLERANCE}). Resample onto an orthogonal grid before separable Gaussian PVC.`,
      );
    }
  }
  const unitScale = SPATIAL_UNIT_MM[header.xyztUnits & 7] ?? 1;
  const pixdimMm = [1, 2, 3].map((i) => Math.abs(header.pixDims[i]) * unitScale);
  for (let a = 0; a < 3; a += 1) {
    if (pixdimMm[a] > 0 && Math.abs(pixdimMm[a] - spacingMm[a]) > SPACING_TOLERANCE_MM) {
      throw new Error(
        `${label} NIfTI pixdim (${pixdimMm.map((v) => v.toFixed(3)).join(' × ')} mm) disagrees with affine column spacing (${spacingMm.map((v) => v.toFixed(3)).join(' × ')} mm). Normalize the NIfTI header so voxel spacing matches native PETPVC.`,
      );
    }
  }
  return spacingMm;
}

export async function readPetNifti(bufferLike, { decompress = null } = {}) {
  const bytes = await maybeInflate(bufferLike, { decompress, maxDecompressedBytes: MAX_DECOMPRESSED_BYTES });
  const header = parseNiftiVolumeHeader(bytes);
  const ndim = header.dims[0];
  if (ndim >= 4 && header.dims.slice(4, ndim + 1).some((d) => d > 1)) {
    const frames = header.dims.slice(4, ndim + 1).reduce((a, b) => a * (b > 1 ? b : 1), 1);
    throw new Error(
      `PET image has ${frames} dynamic frames. PETPVC requires a static 3D PET volume; average dynamic frames before running partial volume correction.`,
    );
  }
  validateOrthogonalHeaderSpacing(header, 'PET volume');

  const vol = await readNiftiVolumeAsync(bytes, {
    maxVoxels: MAX_VOXELS,
    maxDecompressedBytes: MAX_DECOMPRESSED_BYTES,
  });
  for (let i = 0; i < vol.data.length; i += 1) {
    if (!Number.isFinite(vol.data[i])) {
      throw new Error('PET volume contains non-finite (NaN or Infinity) voxel values. Clean the volume before running PETPVC.');
    }
  }
  const spacingMm = spacingFromAffine(vol.affine);
  return {
    ...vol,
    spacingMm,
    voxels: vol.dims[0] * vol.dims[1] * vol.dims[2],
  };
}

export async function readMaskNifti(bufferLike, { decompress = null } = {}) {
  const bytes = await maybeInflate(bufferLike, { decompress, maxDecompressedBytes: MAX_DECOMPRESSED_BYTES });
  const header = parseNiftiVolumeHeader(bytes);
  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 3 || ndim > 7) {
    throw new Error(`Unsupported mask NIfTI dimensionality dim[0]=${ndim}; expected a 3D label map or 4D region mask.`);
  }
  if (ndim >= 5 && header.dims.slice(5, ndim + 1).some((d) => d > 1)) {
    throw new Error('Mask image has more than 4 dimensions. Supply a 3D integer parcellation or 4D region probability mask.');
  }

  const dims = [header.dims[1], header.dims[2], header.dims[3]];
  if (dims.some((d) => !Number.isInteger(d) || d < 2)) {
    throw new Error(`Unsupported mask dimensions: ${dims.join(' × ')}.`);
  }
  const voxels = dims[0] * dims[1] * dims[2];
  if (!Number.isSafeInteger(voxels) || voxels > MAX_VOXELS) {
    throw new Error(`Mask volume (${dims.join(' × ')}) exceeds the ${(MAX_VOXELS / 1e6).toFixed(0)}M-voxel browser limit.`);
  }
  if (header.affine.flat().some((v) => !Number.isFinite(v)) || Math.abs(affineDeterminant3(header.affine)) < 1e-12) {
    throw new Error('Mask has an invalid or singular NIfTI affine.');
  }
  const spacingMm = validateOrthogonalHeaderSpacing(header, 'Parcellation mask');

  const type = SCALAR_TYPES[header.datatype];
  if (!type) {
    throw new Error(`Unsupported mask NIfTI datatype (${header.datatype}).`);
  }
  const minHeaderBytes = header.version === 2 ? 540 : 348;
  const dataOffset = Math.trunc(header.voxOffset);

  const is4D = ndim >= 4;
  if (is4D && header.dims[4] < 2) {
    throw new Error(
      `4D mask has only ${header.dims[4]} region channel; supply at least 2 region channels in a 4D mask or use a 3D integer label map.`,
    );
  }
  const regionCount = is4D ? header.dims[4] : 1;

  if (is4D && regionCount > MAX_REGIONS) {
    throw new Error(`4D mask has ${regionCount} regions, exceeding the browser limit of ${MAX_REGIONS} regions.`);
  }
  const totalValues = voxels * regionCount;
  if (is4D && totalValues * 4 > MAX_4D_MASK_BYTES) {
    const mb = (totalValues * 4) / (1024 * 1024);
    throw new Error(
      `4D mask (${dims.join(' × ')} × ${regionCount}) requires ${mb.toFixed(0)} MiB, exceeding the ${(MAX_4D_MASK_BYTES / (1024 * 1024)).toFixed(0)} MiB browser limit. Use a 3D integer label map or the Standalone PETPVC container.`,
    );
  }
  if (
    !Number.isFinite(header.voxOffset)
    || header.voxOffset !== dataOffset
    || dataOffset < minHeaderBytes
    || dataOffset + totalValues * type.bytes > bytes.byteLength
  ) {
    throw new Error('Mask NIfTI voxel data is truncated or has an invalid vox_offset.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const useScale = Number.isFinite(header.sclSlope) && header.sclSlope !== 0;
  const slope = useScale ? header.sclSlope : 1;
  const inter = useScale && Number.isFinite(header.sclInter) ? header.sclInter : 0;
  const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);
  const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
  const exactIntOffset = type.bigint && slope === 1 && Number.isInteger(inter);
  const interBig = exactIntOffset ? BigInt(inter) : 0n;

  if (!is4D) {
    const labels = new Int16Array(voxels);
    const seen = new Set();
    for (let i = 0; i < voxels; i += 1) {
      const raw = view[type.method](dataOffset + i * type.bytes, header.littleEndian);
      let val;
      if (type.bigint) {
        if (exactIntOffset) {
          const sumBig = raw + interBig;
          if (sumBig < -32768n || sumBig > 32767n) {
            throw new Error(
              '3D mask must contain signed 16-bit integer region labels (-32768..32767), matching pvc_make4d. For fractional probabilities, supply a 4D mask.',
            );
          }
          val = Number(sumBig);
        } else {
          if (raw < MIN_SAFE_BIG || raw > MAX_SAFE_BIG) {
            throw new Error(
              '64-bit integer mask contains raw values outside exact IEEE-754 integer precision (±2^53−1) under non-unit scaling. Re-encode as int16 labels.',
            );
          }
          val = Number(raw) * slope + inter;
        }
      } else {
        val = raw * slope + inter;
      }
      if (!Number.isFinite(val) || Math.round(val) !== val || val < -32768 || val > 32767) {
        throw new Error(
          '3D mask must contain signed 16-bit integer region labels (-32768..32767), matching pvc_make4d. For fractional probabilities, supply a 4D mask.',
        );
      }
      labels[i] = val;
      seen.add(val);
    }
    const labelIds = [...seen].sort((a, b) => a - b);
    if (labelIds.length < 2) {
      throw new Error('Parcellation mask must contain at least 2 distinct regions.');
    }
    if (labelIds.length > MAX_REGIONS) {
      throw new Error(`3D parcellation has ${labelIds.length} distinct labels, exceeding the browser limit of ${MAX_REGIONS} regions.`);
    }
    const indexByLabel = new Map(labelIds.map((id, idx) => [id, idx]));
    const regionIndices = new Uint8Array(voxels);
    for (let i = 0; i < voxels; i += 1) {
      regionIndices[i] = indexByLabel.get(labels[i]);
    }
    return {
      kind: 'discrete',
      dims,
      voxels,
      spacingMm,
      affine: header.affine,
      transforms: header.transforms,
      labels,
      labelIds,
      indexByLabel,
      regionIndices,
      regionCount: labelIds.length,
      uncoveredVoxels: 0,
      incompleteCoverageVoxels: 0,
      warnings: [],
    };
  }

  const data = new Float32Array(totalValues);
  const voxelSums = new Float64Array(voxels);
  for (let r = 0; r < regionCount; r += 1) {
    const base = r * voxels;
    let channelSum = 0.0;
    for (let i = 0; i < voxels; i += 1) {
      const idx = base + i;
      const raw = view[type.method](dataOffset + idx * type.bytes, header.littleEndian);
      if (type.bigint && (raw < MIN_SAFE_BIG || raw > MAX_SAFE_BIG)) {
        throw new Error(`4D mask region ${r + 1} contains 64-bit integer values outside exact precision (±2^53−1).`);
      }
      const val = (type.bigint ? Number(raw) : raw) * slope + inter;
      if (!Number.isFinite(val)) {
        throw new Error(`4D mask region ${r + 1} contains non-finite values.`);
      }
      if (val < -MASK_SUM_TOLERANCE) {
        throw new Error(`4D mask region ${r + 1} contains negative values (${val}). Remove negative voxels before running PETPVC.`);
      }
      if (val > 1.0 + MASK_SUM_TOLERANCE) {
        throw new Error(`4D mask region ${r + 1} contains values > 1 (${val}). Region memberships must lie in [0, 1].`);
      }
      const clamped = val < 0 ? 0.0 : val > 1.0 ? 1.0 : val;
      data[idx] = clamped;
      channelSum += clamped;
      voxelSums[i] += clamped;
    }
    if (channelSum <= 0.0) {
      throw new Error(`4D mask region ${r + 1} has zero sum (no non-zero voxels). Remove empty channels before running PETPVC.`);
    }
  }

  let uncoveredVoxels = 0;
  let incompleteCoverageVoxels = 0;
  for (let i = 0; i < voxels; i += 1) {
    const s = voxelSums[i];
    if (s > 1.0 + MASK_SUM_TOLERANCE) {
      throw new Error(
        `4D mask region memberships sum to ${s.toFixed(4)} (> 1.0) at voxel ${i}. Region channels must sum to <= 1 at every voxel.`,
      );
    }
    if (s === 0) uncoveredVoxels += 1;
    else if (s < 1.0 - MASK_SUM_TOLERANCE) incompleteCoverageVoxels += 1;
  }

  const warnings = [];
  if (uncoveredVoxels > 0) {
    warnings.push(
      `4D mask leaves ${uncoveredVoxels.toLocaleString()} uncovered voxels (sum = 0); add a background channel for full-FOV coverage.`,
    );
  }
  if (incompleteCoverageVoxels > 0) {
    warnings.push(
      `4D mask has partial membership sums (< 1) at ${incompleteCoverageVoxels.toLocaleString()} voxels.`,
    );
  }

  return {
    kind: 'fuzzy',
    dims,
    voxels,
    spacingMm,
    affine: header.affine,
    transforms: header.transforms,
    data,
    labelIds: Array.from({ length: regionCount }, (_, i) => i + 1),
    regionCount,
    uncoveredVoxels,
    incompleteCoverageVoxels,
    warnings,
  };
}

export function gridMismatchRefusal(pet, mask) {
  for (let i = 0; i < 3; i += 1) {
    if (pet.dims[i] !== mask.dims[i]) {
      return `Mask grid (${mask.dims.join(' × ')}) does not match PET grid (${pet.dims.join(' × ')}). Resample the parcellation onto the PET grid first.`;
    }
  }
  for (let i = 0; i < 3; i += 1) {
    if (Math.abs(pet.spacingMm[i] - mask.spacingMm[i]) > SPACING_TOLERANCE_MM) {
      return `Mask voxel spacing (${mask.spacingMm.map((v) => v.toFixed(3)).join(' × ')} mm) does not match PET (${pet.spacingMm.map((v) => v.toFixed(3)).join(' × ')} mm).`;
    }
  }
  const maxDisplacementMm = maxCornerDisplacementMm(pet.affine, mask.affine, pet.dims);
  if (!Number.isFinite(maxDisplacementMm) || maxDisplacementMm > AFFINE_TOLERANCE_MM) {
    return `Mask affine/orientation does not match PET (max corner displacement ${maxDisplacementMm.toFixed(3)} mm exceeds ${AFFINE_TOLERANCE_MM} mm). Co-register and resample the mask onto the PET space first.`;
  }
  return null;
}

export function writeCorrectedPetNifti(correctedPet, petVolume, description = 'PETPVC corrected PET') {
  const buf = writeNiftiVolume(
    {
      data: correctedPet instanceof Float32Array ? correctedPet : new Float32Array(correctedPet),
      dims: petVolume.dims,
      affine: petVolume.affine,
      transforms: petVolume.transforms,
      version: petVolume.version,
    },
    description,
  );
  return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
}
