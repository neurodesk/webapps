// NIfTI-1/2 PET and 3D/4D parcellation mask reader & writer built on the shared
// `@neurodesk/webapp-components/file-io/nifti-volume` module.
import {
  affineDeterminant3,
  parseNiftiVolumeHeader,
  readNiftiVolumeAsync,
  writeNiftiVolume,
} from '@neurodesk/webapp-components/file-io/nifti-volume';

export const MAX_VOXELS = 16_000_000;
export const MAX_REGIONS = 256;
export const MAX_4D_MASK_BYTES = 256 * 1024 * 1024; // 256 MiB dense 4D mask ceiling
export const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
export const SPACING_TOLERANCE_MM = 1e-3;
export const AFFINE_TOLERANCE_MM = 1e-2; // max Euclidean physical displacement across all 8 volume corners
export const SHEAR_TOLERANCE = 1e-3; // max cosine between voxel axes (~0.06 deg)
export const MASK_SUM_TOLERANCE = 1e-3;

const SPATIAL_UNIT_MM = Object.freeze({ 1: 1000, 2: 1, 3: 0.001 });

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

function isGzipBytes(bytes) {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function maybeInflate(bufferLike, { decompress = null, maxDecompressedBytes = MAX_DECOMPRESSED_BYTES } = {}) {
  const bytes = toUint8(bufferLike);
  if (!isGzipBytes(bytes)) return bytes;
  if (typeof decompress === 'function') {
    return toUint8(await decompress(bytes, { maxOutputLength: maxDecompressedBytes }));
  }
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Compressed NIfTI input requires DecompressionStream or a decompress function.');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxDecompressedBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Decompressed NIfTI exceeds the ${(maxDecompressedBytes / (1024 * 1024)).toFixed(0)} MiB browser limit.`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/** Extract physical voxel spacing in mm from a 4x4 affine already scaled to mm. */
export function spacingFromAffine(affine) {
  return [0, 1, 2].map((col) => Math.hypot(affine[0][col], affine[1][col], affine[2][col]));
}

/**
 * Verify that NIfTI affine axes are orthogonal (no shear) and agree with `pixdim[1..3]` in mm
 * so the browser's separable Gaussian PSF matches ITK / native PETPVC.
 */
function validateOrthogonalHeaderSpacing(header, label) {
  const affine = header.affine;
  const spacingMm = spacingFromAffine(affine);
  for (let a = 0; a < 3; a++) {
    if (!Number.isFinite(spacingMm[a]) || spacingMm[a] <= 0) {
      throw new Error(`${label} has invalid voxel spacing along axis ${a}.`);
    }
  }
  // Check orthogonality (no shear) between all pairs of affine columns
  for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
    const dot = affine[0][a] * affine[0][b] + affine[1][a] * affine[1][b] + affine[2][a] * affine[2][b];
    const cos = Math.abs(dot) / (spacingMm[a] * spacingMm[b]);
    if (!Number.isFinite(cos) || cos > SHEAR_TOLERANCE) {
      throw new Error(
        `${label} has a sheared (non-orthogonal) NIfTI affine (axis cosine ${cos.toFixed(4)} > ${SHEAR_TOLERANCE}). Resample onto an orthogonal grid before separable Gaussian PVC.`,
      );
    }
  }
  // Check pixdim[1..3] agreement with affine column norms (ITK reads spacing from pixdim)
  const unitScale = SPATIAL_UNIT_MM[header.xyztUnits & 7] ?? 1;
  const pixdimMm = [1, 2, 3].map((i) => Math.abs(header.pixDims[i]) * unitScale);
  for (let a = 0; a < 3; a++) {
    if (pixdimMm[a] > 0 && Math.abs(pixdimMm[a] - spacingMm[a]) > SPACING_TOLERANCE_MM) {
      throw new Error(
        `${label} NIfTI pixdim (${pixdimMm.map((v) => v.toFixed(3)).join(' × ')} mm) disagrees with affine column spacing (${spacingMm.map((v) => v.toFixed(3)).join(' × ')} mm). Normalize the NIfTI header so voxel spacing matches native PETPVC.`,
      );
    }
  }
  return spacingMm;
}

/**
 * Read a static 3D PET NIfTI volume into Float32Array.
 * Explicitly refuses 4D dynamic PET volumes (upstream PETPVC silently reads frame 0),
 * sheared affines, pixdim/affine spacing disagreements, and non-finite voxels.
 */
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
  for (let i = 0; i < vol.data.length; i++) {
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

/**
 * Read a parcellation mask NIfTI volume:
 * - 3D integer label map (`dim[0] === 3`) -> compact `kind: 'discrete'` (`Int16Array` labels,
 *   dense `Uint8Array` `regionIndices`, sorted `labelIds`, matching `pvc_make4d`).
 * - 4D probabilistic/binary mask (`dim[0] >= 4`, `(X, Y, Z, R)` with `R >= 2`) -> `kind: 'fuzzy'`
 *   (`Float32Array` of `R * N`), enforcing `[0, 1]`, non-empty channels, and voxelwise `sum <= 1 + 1e-3`,
 *   reporting incomplete coverage without normalizing.
 * - Singleton 4D mask `(X, Y, Z, 1)` is refused explicitly instead of silently converting to a 2-region 3D map.
 */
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
    // 3D integer parcellation matching upstream pvc_make4d (signed int16 labels, sorted ascending).
    const labels = new Int16Array(voxels);
    const seen = new Set();
    for (let i = 0; i < voxels; i++) {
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
    // Dense 1-byte-per-voxel region lookup avoids Map.get inside tight GTM/IY/RBV loops (R <= 256).
    const regionIndices = new Uint8Array(voxels);
    for (let i = 0; i < voxels; i++) {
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

  // 4D probabilistic/binary region mask (X, Y, Z, R)
  const data = new Float32Array(totalValues);
  const voxelSums = new Float64Array(voxels);
  for (let r = 0; r < regionCount; r++) {
    const base = r * voxels;
    let channelSum = 0.0;
    for (let i = 0; i < voxels; i++) {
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
  for (let i = 0; i < voxels; i++) {
    const s = voxelSums[i];
    if (s > 1.0 + MASK_SUM_TOLERANCE) {
      throw new Error(
        `4D mask region memberships sum to ${s.toFixed(4)} (> 1.0) at voxel ${i}. Region channels must sum to <= 1 at every voxel.`,
      );
    }
    if (s === 0) uncoveredVoxels++;
    else if (s < 1.0 - MASK_SUM_TOLERANCE) incompleteCoverageVoxels++;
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

/**
 * Validate 3D grid, spacing, and physical world alignment across all eight volume corners
 * between PET and parcellation mask.
 * Deliberately stricter than upstream PETPVC (which overwrites mask direction with PET direction).
 */
export function gridMismatchRefusal(pet, mask) {
  for (let i = 0; i < 3; i++) {
    if (pet.dims[i] !== mask.dims[i]) {
      return `Mask grid (${mask.dims.join(' × ')}) does not match PET grid (${pet.dims.join(' × ')}). Resample the parcellation onto the PET grid first.`;
    }
  }
  for (let i = 0; i < 3; i++) {
    if (Math.abs(pet.spacingMm[i] - mask.spacingMm[i]) > SPACING_TOLERANCE_MM) {
      return `Mask voxel spacing (${mask.spacingMm.map((v) => v.toFixed(3)).join(' × ')} mm) does not match PET (${pet.spacingMm.map((v) => v.toFixed(3)).join(' × ')} mm).`;
    }
  }
  const [nx, ny, nz] = pet.dims;
  let maxDisplacementMm = 0.0;
  for (let corner = 0; corner < 8; corner++) {
    const x = (corner & 1) ? nx - 1 : 0;
    const y = (corner & 2) ? ny - 1 : 0;
    const z = (corner & 4) ? nz - 1 : 0;
    let distSq = 0.0;
    for (let row = 0; row < 3; row++) {
      const pRow = pet.affine[row];
      const mRow = mask.affine[row];
      const d = (pRow[0] - mRow[0]) * x + (pRow[1] - mRow[1]) * y + (pRow[2] - mRow[2]) * z + (pRow[3] - mRow[3]);
      distSq += d * d;
    }
    const dist = Math.sqrt(distSq);
    if (!Number.isFinite(dist) || dist > maxDisplacementMm) maxDisplacementMm = dist;
  }
  if (!Number.isFinite(maxDisplacementMm) || maxDisplacementMm > AFFINE_TOLERANCE_MM) {
    return `Mask affine/orientation does not match PET (max corner displacement ${maxDisplacementMm.toFixed(3)} mm exceeds ${AFFINE_TOLERANCE_MM} mm). Co-register and resample the mask onto the PET space first.`;
  }
  return null;
}

/** Write a physical Float32 NIfTI volume preserving the input PET spatial transforms with identity scaling. */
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
