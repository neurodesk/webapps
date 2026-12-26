// Unified NIfTI-1/2 orientation reader and serialization helpers shared by AURORA and GlioMODA
// across both Node CLI and browser Web Workers.
//
// Orientation contract:
//   - Uses NiBabel / NiiVue / Neurodesk precedence: sform (sform_code > 0) > qform (qform_code > 0)
//     > pixdim LAS-centered fallback.
//   - Scales spatial units (xyzt_units & 7) identically everywhere: 1 = m (x1000), 2 or 0 = mm (x1),
//     3 = um (x0.001); unknown spatial unit codes (4..7) are refused.
//   - When both sform_code > 0 and qform_code > 0:
//     * Opposite handedness (sign(det(sform)) !== sign(det(qform))) -> hard Error (refused).
//     * Same handedness with max 8-corner physical discrepancy > 1.0 mm -> uses sform and emits a warning,
//       and marks the header ambiguous so preprocessed outputs write a clean consistent mm header.
//   - When both sform_code <= 0 and qform_code <= 0 -> uses LAS-centered pixdim fallback and emits a warning.
import { createUint8Nifti } from '@neurodesk/webapp-components/file-io/nifti';
import {
  affineDeterminant3,
  computeQformAffine,
  parseNiftiVolumeHeader,
  readNiftiVolume,
} from '@neurodesk/webapp-components/file-io/nifti-volume';
import { writeVolume } from '@neurodesk/synthsr';
import { UserFacingError, classifyErrorReason } from './errors.js';

const SPATIAL_UNIT_MM = Object.freeze({ 0: 1, 1: 1000, 2: 1, 3: 0.001 });
export const SFORM_QFORM_WARN_MM = 1.0;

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

function scaleAffine(affine, scale) {
  if (scale === 1) return affine.map((row) => Array.from(row));
  return affine.map((row, r) => Array.from(row, (v) => (r < 3 ? v * scale : v)));
}

function maxCornerDiscrepancyMm(affineA, affineB, dims) {
  let maxDist = 0;
  for (let corner = 0; corner < 8; corner++) {
    const i = corner & 1 ? dims[0] - 1 : 0;
    const j = corner & 2 ? dims[1] - 1 : 0;
    const k = corner & 4 ? dims[2] - 1 : 0;
    const ax = affineA[0][0] * i + affineA[0][1] * j + affineA[0][2] * k + affineA[0][3];
    const ay = affineA[1][0] * i + affineA[1][1] * j + affineA[1][2] * k + affineA[1][3];
    const az = affineA[2][0] * i + affineA[2][1] * j + affineA[2][2] * k + affineA[2][3];
    const bx = affineB[0][0] * i + affineB[0][1] * j + affineB[0][2] * k + affineB[0][3];
    const by = affineB[1][0] * i + affineB[1][1] * j + affineB[1][2] * k + affineB[1][3];
    const bz = affineB[2][0] * i + affineB[2][1] * j + affineB[2][2] * k + affineB[2][3];
    const dist = Math.hypot(ax - bx, ay - by, az - bz);
    if (!Number.isFinite(dist)) return Infinity;
    if (dist > maxDist) maxDist = dist;
  }
  return maxDist;
}

/**
 * Inspect uncompressed NIfTI header orientation consistency and unit scaling.
 * Throws on invalid spatial unit codes or conflicting sform/qform handedness.
 */
export function inspectNativeNiftiHeader(bytes, label = 'input') {
  const u8 = toUint8(bytes);
  let header;
  try {
    header = parseNiftiVolumeHeader(u8);
  } catch (error) {
    throw new UserFacingError(`${label}: could not read NIfTI header (${classifyErrorReason(error)}).`);
  }
  const unitCode = header.xyztUnits & 7;
  if (!Object.hasOwn(SPATIAL_UNIT_MM, unitCode)) {
    throw new UserFacingError(`${label}: unsupported NIfTI spatial unit code ${unitCode} (xyzt_units=${header.xyztUnits}). Expected m, mm, um, or unspecified.`);
  }
  const unitScale = SPATIAL_UNIT_MM[unitCode];
  const dims = [header.dims[1], header.dims[2], header.dims[3]];
  const warnings = [];
  let headerAmbiguous = false;
  let maxCornerDiffMm = 0;

  if (header.sformCode > 0 && header.qformCode > 0) {
    const sformAffine = scaleAffine([
      [...header.transforms.srowX],
      [...header.transforms.srowY],
      [...header.transforms.srowZ],
      [0, 0, 0, 1],
    ], unitScale);
    const qformAffine = scaleAffine(
      computeQformAffine({ ...header.transforms, version: header.version }),
      unitScale,
    );
    const detS = affineDeterminant3(sformAffine);
    const detQ = affineDeterminant3(qformAffine);
    if (!Number.isFinite(detS) || Math.abs(detS) < 1e-12 || !Number.isFinite(detQ) || Math.abs(detQ) < 1e-12) {
      throw new UserFacingError(`${label}: singular or non-finite sform/qform transform.`);
    }
    if (Math.sign(detS) !== Math.sign(detQ)) {
      throw new UserFacingError(
        `${label}: conflicting sform (det ${detS.toFixed(4)}) and qform (det ${detQ.toFixed(4)}) have opposite handedness. Fix the NIfTI header before processing.`,
      );
    }
    maxCornerDiffMm = maxCornerDiscrepancyMm(sformAffine, qformAffine, dims);
    if (!Number.isFinite(maxCornerDiffMm)) {
      throw new UserFacingError(`${label}: non-finite sform/qform corner coordinates.`);
    }
    if (maxCornerDiffMm > SFORM_QFORM_WARN_MM) {
      headerAmbiguous = true;
      warnings.push(
        `${label}: sform and qform differ by up to ${maxCornerDiffMm.toFixed(2)} mm across volume corners (same handedness); using sform (Neurodesk standard).`,
      );
    }
  } else if (header.sformCode <= 0 && header.qformCode <= 0) {
    headerAmbiguous = true;
    warnings.push(
      `${label}: missing both sform_code and qform_code; using pixdim-based LAS orientation fallback.`,
    );
  }

  const nonMmUnits = unitCode === 1 || unitCode === 3;
  return {
    header,
    dims,
    unitCode,
    unitScale,
    nonMmUnits,
    headerAmbiguous,
    maxCornerDiffMm: Number(maxCornerDiffMm.toFixed(4)),
    warnings,
  };
}

/**
 * Canonical synchronous NIfTI reader for both Node CLI and pure unit tests.
 * Pass `{ decompress }` (e.g. `gunzipSync`) to accept `.nii.gz`.
 */
export function readNativeNifti(bufferLike, { label = 'volume', decompress = null, maxDecompressedBytes = 512 * 1024 * 1024 } = {}) {
  let bytes = toUint8(bufferLike);
  if (isGzipBytes(bytes)) {
    if (typeof decompress !== 'function') {
      throw new UserFacingError(`${label}: compressed NIfTI input requires a decompress function.`);
    }
    try {
      bytes = toUint8(decompress(bytes, { maxOutputLength: maxDecompressedBytes }));
    } catch {
      throw new UserFacingError(`${label}: could not decompress gzip NIfTI (damaged gzip).`);
    }
  }
  const inspection = inspectNativeNiftiHeader(bytes, label);
  let vol;
  try {
    vol = readNiftiVolume(bytes, { maxDecompressedBytes });
  } catch (error) {
    throw new UserFacingError(`${label}: could not read NIfTI data (${classifyErrorReason(error)}).`);
  }
  // Keep a clean 352-byte NIfTI-1 header copy (resetting vox_offset=352 and clearing
  // extension bytes so AFNI/custom extensions never leave dangling offsets or Buffer-pool
  // slices) whenever the source header is clean and in mm (or unspecified=mm).
  let headerBytes = null;
  if (vol.version === 1 && !inspection.headerAmbiguous && !inspection.nonMmUnits && bytes.byteLength >= 352) {
    const hdrCopy = Uint8Array.prototype.slice.call(bytes, 0, 352);
    const dv = new DataView(hdrCopy.buffer, hdrCopy.byteOffset, 352);
    const littleEndian = dv.getInt32(0, true) === 348;
    const rawVoxOffset = dv.getFloat32(108, littleEndian);
    if (rawVoxOffset !== 352 || hdrCopy[348] !== 0 || hdrCopy[349] !== 0 || hdrCopy[350] !== 0 || hdrCopy[351] !== 0) {
      dv.setFloat32(108, 352, littleEndian);
      hdrCopy[348] = 0;
      hdrCopy[349] = 0;
      hdrCopy[350] = 0;
      hdrCopy[351] = 0;
    }
    headerBytes = hdrCopy.buffer;
  }
  return {
    data: vol.data instanceof Float32Array ? vol.data : Float32Array.from(vol.data),
    dims: vol.dims,
    affine: vol.affine,
    version: vol.version,
    affineSource: vol.affineSource,
    xyztUnits: vol.xyztUnits,
    headerBytes,
    headerAmbiguous: inspection.headerAmbiguous,
    warnings: inspection.warnings,
  };
}

/**
 * Async variant for browser Web Workers (supports `.nii.gz` via bounded DecompressionStream).
 */
export async function readNativeNiftiAsync(
  bufferLike,
  { label = 'volume', decompress = null, maxDecompressedBytes = 512 * 1024 * 1024 } = {},
) {
  let bytes = toUint8(bufferLike);
  if (isGzipBytes(bytes)) {
    if (typeof decompress === 'function') {
      try {
        bytes = toUint8(await decompress(bytes, { maxOutputLength: maxDecompressedBytes }));
      } catch {
        throw new UserFacingError(`${label}: could not decompress gzip NIfTI (damaged gzip).`);
      }
    } else if (typeof DecompressionStream === 'function') {
      try {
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
            throw new UserFacingError(`${label}: decompressed NIfTI exceeds maximum allowed size (${maxDecompressedBytes} bytes).`);
          }
          chunks.push(value);
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        bytes = merged;
      } catch (error) {
        if (error?.userFacing) throw error;
        throw new UserFacingError(`${label}: could not decompress gzip NIfTI (damaged gzip).`);
      }
    } else {
      throw new UserFacingError(`${label}: compressed NIfTI input requires DecompressionStream or a decompress function.`);
    }
  }
  return readNativeNifti(bytes, { label, maxDecompressedBytes });
}

/** Encode a Float32 or Uint8 `{ data, dims, affine }` volume as uncompressed NIfTI-1 Uint8Array. */
export function encodeNiftiVolume(volume, description = 'neurodesk brats-preprocess') {
  const data = volume.data instanceof Float32Array || volume.data instanceof Uint8Array
    ? volume.data
    : Float32Array.from(volume.data);
  return new Uint8Array(writeVolume({ data, dims: volume.dims, affine: volume.affine }, description));
}

/** Decode uncompressed NIfTI bytes into `{ data: Float32Array, dims, affine, headerBytes, warnings }`. */
export function decodeRawNifti(bytes, label = 'volume.nii') {
  return readNativeNifti(bytes, { label });
}

/**
 * Write a Uint8 mask or label volume preserving the clean source NIfTI-1 header whenever
 * available; falls back to writing a clean mm sform-only NIfTI-1 header when the source
 * header was ambiguous, NIfTI-2, or non-mm.
 */
export function encodeUint8MatchingNative({ data, dims, affine, headerBytes }, description = 'neurodesk mask') {
  const mask = data instanceof Uint8Array ? data : Uint8Array.from(data);
  if (headerBytes && headerBytes.byteLength >= 352) {
    return new Uint8Array(createUint8Nifti(mask, headerBytes, dims));
  }
  return new Uint8Array(writeVolume({ data: mask, dims, affine }, description));
}
