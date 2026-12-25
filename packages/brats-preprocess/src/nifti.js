// NIfTI serialization helpers for Greedy rigid registration and native-grid mask/label output.
import { createUint8Nifti } from '@neurodesk/webapp-components/file-io/nifti';
import { readNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';
import { writeVolume } from '@neurodesk/synthsr';

/** Encode a Float32 or Uint8 `{ data, dims, affine }` volume as uncompressed NIfTI-1 Uint8Array. */
export function encodeNiftiVolume(volume, description = 'neurodesk brats-preprocess') {
  const data = volume.data instanceof Float32Array || volume.data instanceof Uint8Array
    ? volume.data
    : Float32Array.from(volume.data);
  return new Uint8Array(writeVolume({ data, dims: volume.dims, affine: volume.affine }, description));
}

/** Decode uncompressed NIfTI bytes into `{ data: Float32Array, dims, affine, headerBytes }`. */
export function decodeRawNifti(bytes, label = 'volume.nii') {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const vol = readNiftiVolume(u8, label);
  const headerBytes = vol.version === 1 && u8.byteLength >= 352
    ? u8.slice(0, 352).buffer
    : null;
  return {
    data: vol.data instanceof Float32Array ? vol.data : Float32Array.from(vol.data),
    dims: vol.dims,
    affine: vol.affine,
    headerBytes,
  };
}

/**
 * Write a Uint8 mask or label volume preserving the source NIfTI-1 header (qform + sform)
 * whenever available so scanner grid checks see an exact match to the native input.
 */
export function encodeUint8MatchingNative({ data, dims, affine, headerBytes }, description = 'neurodesk mask') {
  const mask = data instanceof Uint8Array ? data : Uint8Array.from(data);
  if (headerBytes && headerBytes.byteLength >= 352) {
    return new Uint8Array(createUint8Nifti(mask, headerBytes, dims));
  }
  return new Uint8Array(writeVolume({ data: mask, dims, affine }, description));
}
