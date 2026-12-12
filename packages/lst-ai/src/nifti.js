import { readVolume, writeVolume } from '@neurodesk/synthsr';

// Standard NIfTI-1 nifti_mat44_to_quatern: decompose affine 3x3 into (qfac, qb, qc, qd, pixdim[1..3]).
export function affineToQuaternion(affine) {
  let r11 = affine[0][0], r12 = affine[0][1], r13 = affine[0][2];
  let r21 = affine[1][0], r22 = affine[1][1], r23 = affine[1][2];
  let r31 = affine[2][0], r32 = affine[2][1], r33 = affine[2][2];

  const dx = Math.hypot(r11, r21, r31) || 1;
  const dy = Math.hypot(r12, r22, r32) || 1;
  let dz = Math.hypot(r13, r23, r33) || 1;
  r11 /= dx; r21 /= dx; r31 /= dx;
  r12 /= dy; r22 /= dy; r32 /= dy;
  r13 /= dz; r23 /= dz; r33 /= dz;

  const det = r11 * (r22 * r33 - r23 * r32) - r12 * (r21 * r33 - r23 * r31) + r13 * (r21 * r32 - r22 * r31);
  const qfac = det >= 0 ? 1 : -1;
  if (qfac < 0) { r13 = -r13; r23 = -r23; r33 = -r33; }

  // Gram-Schmidt re-orthogonalization in case of slight shear
  const dot12 = r11 * r12 + r21 * r22 + r31 * r32;
  r12 -= dot12 * r11; r22 -= dot12 * r21; r32 -= dot12 * r31;
  const n2 = Math.hypot(r12, r22, r32) || 1;
  r12 /= n2; r22 /= n2; r32 /= n2;
  r13 = r21 * r32 - r31 * r22;
  r23 = r31 * r12 - r11 * r32;
  r33 = r11 * r22 - r21 * r12;

  let a = r11 + r22 + r33 + 1;
  let b, c, d;
  if (a > 0.5) {
    a = 0.5 * Math.sqrt(a);
    b = 0.25 * (r32 - r23) / a;
    c = 0.25 * (r13 - r31) / a;
    d = 0.25 * (r21 - r12) / a;
  } else {
    let xd = 1 + r11 - (r22 + r33);
    let yd = 1 + r22 - (r11 + r33);
    let zd = 1 + r33 - (r11 + r22);
    if (xd > 1) {
      b = 0.5 * Math.sqrt(xd);
      c = 0.25 * (r12 + r21) / b;
      d = 0.25 * (r13 + r31) / b;
      a = 0.25 * (r32 - r23) / b;
    } else if (yd > 1) {
      c = 0.5 * Math.sqrt(yd);
      b = 0.25 * (r12 + r21) / c;
      d = 0.25 * (r23 + r32) / c;
      a = 0.25 * (r13 - r31) / c;
    } else {
      d = 0.5 * Math.sqrt(Math.max(0, zd));
      b = 0.25 * (r13 + r31) / d;
      c = 0.25 * (r23 + r32) / d;
      a = 0.25 * (r21 - r12) / d;
    }
    if (a < 0) { b = -b; c = -c; d = -d; }
  }
  return {
    qfac,
    pixdim: [dx, dy, dz],
    quatern: [b, c, d],
    qoffset: [affine[0][3], affine[1][3], affine[2][3]],
  };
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

export function voxelSpacing(affine) {
  return [0, 1, 2].map((axis) => Math.hypot(affine[0][axis], affine[1][axis], affine[2][axis]));
}
