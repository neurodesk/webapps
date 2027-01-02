import { affineToQuaternion as affineToQuaternionBase, spacingFromAffine as voxelSpacing } from '@neurodesk/nifti-io';
import { readVolume, writeVolume } from '@neurodesk/synthsr';

export { voxelSpacing };

// Standard NIfTI-1 nifti_mat44_to_quatern with Gram-Schmidt re-orthogonalization.
export function affineToQuaternion(affine) {
  return affineToQuaternionBase(affine, { orthogonalize: true });
}

// Write an uncompressed NIfTI-1 ArrayBuffer with BOTH sform and qform set to `affine`
// (matching lst_ai/utils.py:harmonize_affines so greedy and NIfTI readers always agree).
export function writeHarmonizedNifti({ data, dims, affine }, description = 'LST-AI') {
  const buffer = writeVolume({ data, dims, affine }, description);
  const view = new DataView(buffer);
  const { qfac, pixdim, quatern, qoffset } = affineToQuaternion(affine);
  view.setFloat32(76, qfac, true);
  view.setFloat32(80, pixdim[0], true);
  view.setFloat32(84, pixdim[1], true);
  view.setFloat32(88, pixdim[2], true);
  view.setInt16(252, 1, true); // qform_code = 1
  view.setInt16(254, 1, true); // sform_code = 1
  view.setFloat32(256, quatern[0], true);
  view.setFloat32(260, quatern[1], true);
  view.setFloat32(264, quatern[2], true);
  view.setFloat32(268, qoffset[0], true);
  view.setFloat32(272, qoffset[1], true);
  view.setFloat32(276, qoffset[2], true);
  return buffer;
}

// Decode any NIfTI (.nii or .nii.gz) into a float32 volume and harmonized uncompressed .nii Uint8Array.
export function loadAndHarmonize(buffer, { maxVoxels = 128 * 1024 * 1024 } = {}) {
  const ab = buffer instanceof ArrayBuffer
    ? buffer
    : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  const volume = readVolume(ab, { maxVoxels });
  const harmonized = new Uint8Array(writeHarmonizedNifti(volume, 'LST-AI input'));
  return { volume, bytes: harmonized };
}
