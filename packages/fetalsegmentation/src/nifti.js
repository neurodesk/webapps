/**
 * NIfTI-1 3D reader (extracting frame 0 for 4D inputs, matching SVRTK
 * `mirtk extract-image-region -Rt1 0 -Rt2 0`) and gzipped uint8 label-map writer.
 * Built on @neurodesk/webapp-components/file-io/nifti and fflate.
 */
import { gunzipSync, gzipSync } from 'fflate';
import {
  createNiftiFromData,
  createNiftiHeaderFromVolume,
  isValidNifti1,
  parseNiftiHeader,
  readNiftiImageData,
} from '@neurodesk/webapp-components/file-io/nifti';

export const SPATIAL_UNIT_MM = Object.freeze({
  0: 1,
  1: 1000,
  2: 1,
  3: 0.001,
});

export const MAX_INPUT_VOXELS = 512 * 512 * 512;

function isGzip(bytes) {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function maybeGunzip(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return isGzip(u8) ? gunzipSync(u8) : u8;
}

export function det3x3(m) {
  return (
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
  );
}

export function invert4x4(m) {
  const a00 = m[0][0], a01 = m[0][1], a02 = m[0][2], tx = m[0][3];
  const a10 = m[1][0], a11 = m[1][1], a12 = m[1][2], ty = m[1][3];
  const a20 = m[2][0], a21 = m[2][1], a22 = m[2][2], tz = m[2][3];
  const det = det3x3(m);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    throw new Error('Singular 4x4 affine matrix.');
  }
  const invDet = 1 / det;
  const r00 = (a11 * a22 - a12 * a21) * invDet;
  const r01 = (a02 * a21 - a01 * a22) * invDet;
  const r02 = (a01 * a12 - a02 * a11) * invDet;
  const r10 = (a12 * a20 - a10 * a22) * invDet;
  const r11 = (a00 * a22 - a02 * a20) * invDet;
  const r12 = (a02 * a10 - a00 * a12) * invDet;
  const r20 = (a10 * a21 - a11 * a20) * invDet;
  const r21 = (a01 * a20 - a00 * a21) * invDet;
  const r22 = (a00 * a11 - a01 * a10) * invDet;
  return [
    [r00, r01, r02, -(r00 * tx + r01 * ty + r02 * tz)],
    [r10, r11, r12, -(r10 * tx + r11 * ty + r12 * tz)],
    [r20, r21, r22, -(r20 * tx + r21 * ty + r22 * tz)],
    [0, 0, 0, 1],
  ];
}

export function multiply4x4(A, B) {
  const out = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 1],
  ];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      out[r][c] = A[r][0] * B[0][c] + A[r][1] * B[1][c] + A[r][2] * B[2][c] + (c === 3 ? A[r][3] : 0);
    }
  }
  return out;
}

export function spacingFromAffine(affine) {
  return [0, 1, 2].map((col) => Math.hypot(affine[0][col], affine[1][col], affine[2][col]));
}

export function computeVoxelVolumeMm3(affine) {
  const det = Math.abs(det3x3(affine));
  if (!Number.isFinite(det) || det <= 0) {
    throw new Error('Invalid NIfTI affine: spatial determinant must be finite and non-zero.');
  }
  return det;
}

function validateAndScaleAffine(rawAffine, xyztUnits) {
  const scale = SPATIAL_UNIT_MM[xyztUnits & 7] ?? 1;
  if (!Array.isArray(rawAffine) || rawAffine.length !== 4) {
    throw new Error('Invalid NIfTI affine: expected 4x4 matrix.');
  }
  const affine = rawAffine.map((row, r) => {
    if (!row || row.length !== 4) throw new Error('Invalid NIfTI affine row.');
    return [0, 1, 2, 3].map((c) => {
      const val = Number(row[c]);
      if (!Number.isFinite(val)) throw new Error('Invalid NIfTI affine: non-finite value.');
      return r < 3 ? val * scale : val;
    });
  });
  const det = Math.abs(det3x3(affine));
  if (!Number.isFinite(det) || det < 1e-12) {
    throw new Error('Invalid NIfTI affine: singular spatial transform.');
  }
  return affine;
}

/**
 * Parse a NIfTI-1 (.nii or .nii.gz) buffer into a 3D Float32Array in NIfTI (x, y, z)
 * Fortran-style linear layout (`x + y*nx + z*nx*ny`) with mm-scaled 4x4 RAS affine.
 * For 4D volumes, frame 0 is extracted (matching SVRTK `extract-image-region -Rt1 0 -Rt2 0`).
 */
export function parseNifti3D(inputBytes, { maxVoxels = MAX_INPUT_VOXELS } = {}) {
  const raw = maybeGunzip(inputBytes);
  if (raw.byteLength < 348 || !isValidNifti1(raw)) {
    throw new Error('Not a valid NIfTI-1 file.');
  }
  const header = parseNiftiHeader(raw);
  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 3 || ndim > 7) {
    throw new Error(`Unsupported NIfTI dimensionality: ${ndim}D (expected 3D).`);
  }
  const dims = [header.dims[1], header.dims[2], header.dims[3]];
  if (dims.some((d) => !Number.isInteger(d) || d < 2)) {
    throw new Error(`Invalid NIfTI dimensions: ${dims.join(' × ')}.`);
  }
  const nVoxels = dims[0] * dims[1] * dims[2];
  if (nVoxels > maxVoxels) {
    throw new Error(`Input volume has ${nVoxels.toLocaleString()} voxels, exceeding the ${maxVoxels.toLocaleString()} voxel browser limit.`);
  }
  const numFrames = ndim >= 4 && header.dims[4] > 1 ? header.dims[4] : 1;
  const affine = validateAndScaleAffine(header.affine, header.xyztUnits);
  const spacing = spacingFromAffine(affine);

  const { data } = readNiftiImageData(raw, Float32Array);

  return {
    dims,
    spacing,
    affine,
    data,
    header,
    extractedFrame0: numFrames > 1,
    originalFrames: numFrames,
    voxelVolumeMm3: computeVoxelVolumeMm3(affine),
  };
}

function rotationMatrixToQuaternion(R) {
  const trace = R[0][0] + R[1][1] + R[2][2];
  let a, b, c, d;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    a = 0.25 / s;
    b = (R[2][1] - R[1][2]) * s;
    c = (R[0][2] - R[2][0]) * s;
    d = (R[1][0] - R[0][1]) * s;
  } else if (R[0][0] > R[1][1] && R[0][0] > R[2][2]) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + R[0][0] - R[1][1] - R[2][2]));
    a = (R[2][1] - R[1][2]) / s;
    b = 0.25 * s;
    c = (R[0][1] + R[1][0]) / s;
    d = (R[0][2] + R[2][0]) / s;
  } else if (R[1][1] > R[2][2]) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + R[1][1] - R[0][0] - R[2][2]));
    a = (R[0][2] - R[2][0]) / s;
    b = (R[0][1] + R[1][0]) / s;
    c = 0.25 * s;
    d = (R[1][2] + R[2][1]) / s;
  } else {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + R[2][2] - R[0][0] - R[1][1]));
    a = (R[1][0] - R[0][1]) / s;
    b = (R[0][2] + R[2][0]) / s;
    c = (R[1][2] + R[2][1]) / s;
    d = 0.25 * s;
  }
  if (a < 0) {
    b = -b;
    c = -c;
    d = -d;
  }
  return [b, c, d];
}

function buildLabelHeader(dims, affine, description) {
  const [nx, ny, nz] = dims;
  const [sx, sy, sz] = spacingFromAffine(affine);
  const det = det3x3(affine);
  const qfac = det < 0 ? -1 : 1;

  const headerBuf = createNiftiHeaderFromVolume({
    hdr: {
      dims: [3, nx, ny, nz, 1, 1, 1, 1],
      pixDims: [qfac, sx, sy, sz, 1, 1, 1, 1],
      affine,
      qform_code: 0,
      sform_code: 1,
    },
  });
  const bytes = new Uint8Array(headerBuf);
  const dv = new DataView(headerBuf);
  bytes[123] = 2; // NIFTI_UNITS_MM
  dv.setInt16(68, 1002, true); // NIFTI_INTENT_LABEL
  bytes.fill(0, 148, 228);
  bytes.set(new TextEncoder().encode(description.slice(0, 79)), 148);

  const R = [
    [affine[0][0] / sx, affine[0][1] / sy, (affine[0][2] / sz) * qfac],
    [affine[1][0] / sx, affine[1][1] / sy, (affine[1][2] / sz) * qfac],
    [affine[2][0] / sx, affine[2][1] / sy, (affine[2][2] / sz) * qfac],
  ];
  const dot01 = R[0][0] * R[0][1] + R[1][0] * R[1][1] + R[2][0] * R[2][1];
  const dot02 = R[0][0] * R[0][2] + R[1][0] * R[1][2] + R[2][0] * R[2][2];
  const dot12 = R[0][1] * R[0][2] + R[1][1] * R[1][2] + R[2][1] * R[2][2];
  if (Math.abs(dot01) < 1e-4 && Math.abs(dot02) < 1e-4 && Math.abs(dot12) < 1e-4) {
    const [qb, qc, qd] = rotationMatrixToQuaternion(R);
    dv.setInt16(252, 1, true);
    dv.setFloat32(256, qb, true);
    dv.setFloat32(260, qc, true);
    dv.setFloat32(264, qd, true);
    dv.setFloat32(268, affine[0][3], true);
    dv.setFloat32(272, affine[1][3], true);
    dv.setFloat32(276, affine[2][3], true);
  }
  return bytes;
}

/**
 * Serialize a uint8 3D label map to gzipped NIfTI-1 (.nii.gz) preserving exact
 * input dimensions and RAS mm affine (sform + qform).
 */
export function writeLabelNiftiGz(labels, dims, affine, { description = 'SVRTK BOUNTI fetal brain segmentation' } = {}) {
  const nVoxels = dims[0] * dims[1] * dims[2];
  if (labels.length !== nVoxels) {
    throw new Error(`Label buffer length (${labels.length}) does not match dims (${dims.join('×')}).`);
  }
  const u8 = labels instanceof Uint8Array ? labels : Uint8Array.from(labels, (v) => Math.max(0, Math.min(255, Math.round(v))));
  const headerBytes = buildLabelHeader(dims, affine, description);
  const nii = createNiftiFromData(u8, headerBytes, { dims, clampCalMax: false });
  return gzipSync(new Uint8Array(nii), { level: 6 });
}
