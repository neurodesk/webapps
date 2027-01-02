// Unified NIfTI-1/2 orientation reader and serialization helpers shared by AURORA and GlioMODA
// across both Node CLI and browser Web Workers, built on @neurodesk/nifti-io.
import {
  SPATIAL_UNIT_MM,
  affineDeterminant3,
  computeQformAffine,
  createUint8Nifti,
  inflateGzip,
  isGzipped,
  maxCornerDiscrepancyMm as maxCornerDisplacementMm,
  parseNiftiVolumeHeader,
  readNiftiVolume,
  writeNiftiVolume,
} from '@neurodesk/nifti-io';
import { UserFacingError, classifyErrorReason } from './errors.js';

export const SFORM_QFORM_WARN_MM = 1.0;

function toUint8(bufferLike) {
  if (bufferLike instanceof Uint8Array) return bufferLike;
  if (bufferLike instanceof ArrayBuffer) return new Uint8Array(bufferLike);
  if (ArrayBuffer.isView(bufferLike)) {
    return new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);
  }
  throw new Error('Expected an ArrayBuffer or typed array.');
}

function scaleAffine(affine, scale) {
  if (scale === 1) return affine.map((row) => Array.from(row));
  return affine.map((row, r) => Array.from(row, (v) => (r < 3 ? v * scale : v)));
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
    maxCornerDiffMm = maxCornerDisplacementMm(sformAffine, qformAffine, dims);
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
  if (isGzipped(bytes)) {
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
  if (isGzipped(bytes)) {
    if (typeof decompress === 'function') {
      try {
        bytes = toUint8(await decompress(bytes, { maxOutputLength: maxDecompressedBytes }));
      } catch {
        throw new UserFacingError(`${label}: could not decompress gzip NIfTI (damaged gzip).`);
      }
    } else if (typeof DecompressionStream === 'function') {
      try {
        bytes = await inflateGzip(bytes, { maxOutputBytes: maxDecompressedBytes });
      } catch (error) {
        if (/exceeds the maximum allowed size/i.test(error?.message ?? '')) {
          throw new UserFacingError(`${label}: decompressed NIfTI exceeds maximum allowed size (${maxDecompressedBytes} bytes).`);
        }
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
  return new Uint8Array(writeNiftiVolume({ data, dims: volume.dims, affine: volume.affine, version: 1 }, description));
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
  return new Uint8Array(writeNiftiVolume({ data: mask, dims, affine, version: 1 }, description));
}
