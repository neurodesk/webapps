/**
 * NIfTI-1 3D/4D reader & gzipped writer built on @neurodesk/nifti-io.
 * Validates NIfTI magic, dimensionality, positive dimensions, voxel offset, finite affine,
 * honours xyzt_units spatial scaling, and computes exact determinant voxel volume in mm^3.
 */
import { gunzipSync, gzipSync } from 'fflate';
import {
  SPATIAL_UNIT_MM,
  affineDeterminant3,
  affineToQuaternion,
  createNiftiFromData,
  createNiftiHeaderFromVolume,
  isGzipped,
  isOrthonormalAffine,
  isValidNifti1,
  parseNiftiHeader,
  readNiftiFrames,
  sameNiftiGrid,
} from '@neurodesk/nifti-io';

export { SPATIAL_UNIT_MM, sameNiftiGrid };

export function maybeGunzip(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return isGzipped(u8) ? gunzipSync(u8) : u8;
}

export function det3x3(affine) {
  return affineDeterminant3(affine);
}

/**
 * Exact physical voxel volume in mm^3 from the spatial 3x3 affine determinant,
 * honouring NIfTI xyzt_units spatial scaling. Works accurately for sheared affines.
 */
export function computeVoxelVolumeMm3(affine, xyztUnits = 2) {
  const scale = SPATIAL_UNIT_MM[xyztUnits & 7] ?? 1;
  const det = Math.abs(det3x3(affine));
  if (!Number.isFinite(det) || det <= 0) {
    throw new Error('Invalid NIfTI affine: spatial determinant must be finite and non-zero.');
  }
  return det * scale * scale * scale;
}

function validateAffine(affine) {
  if (!Array.isArray(affine) || affine.length !== 4) {
    throw new Error('Invalid NIfTI affine: expected 4x4 matrix.');
  }
  const plain = [];
  for (let r = 0; r < 4; r += 1) {
    const row = affine[r];
    if (!row || row.length !== 4) {
      throw new Error('Invalid NIfTI affine: each row must have 4 entries.');
    }
    const vals = [Number(row[0]), Number(row[1]), Number(row[2]), Number(row[3])];
    if (!vals.every(Number.isFinite)) {
      throw new Error('Invalid NIfTI affine: matrix contains non-finite values.');
    }
    plain.push(vals);
  }
  const det = Math.abs(det3x3(plain));
  if (!Number.isFinite(det) || det === 0) {
    throw new Error('Invalid NIfTI affine: singular spatial transform (zero determinant).');
  }
  return plain;
}

export function parseNifti(inputBytes) {
  const raw = maybeGunzip(inputBytes);
  if (raw.byteLength < 348 || !isValidNifti1(raw)) {
    throw new Error('Invalid NIfTI-1 file: missing NIfTI-1 magic header.');
  }
  const header = parseNiftiHeader(raw);
  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 3 || ndim > 7) {
    throw new Error(`Unsupported NIfTI dimensionality: dim[0]=${ndim} (expected 3D or 4D).`);
  }
  for (let d = 5; d <= ndim; d += 1) {
    if (header.dims[d] > 1) {
      throw new Error(`Unsupported ${ndim}D NIfTI volume (dim[${d}]=${header.dims[d]}); only 3D and 4D volumes are supported.`);
    }
  }
  const nx = header.dims[1];
  const ny = header.dims[2];
  const nz = header.dims[3];
  const nt = ndim >= 4 ? header.dims[4] : 1;
  if (nx < 1 || ny < 1 || nz < 1 || nt < 1) {
    throw new Error(`Invalid NIfTI dimensions: [${nx}, ${ny}, ${nz}, ${nt}].`);
  }
  if (!Number.isFinite(header.voxOffset) || header.voxOffset < 348 || Math.ceil(header.voxOffset) > raw.byteLength) {
    throw new Error(`Invalid NIfTI voxel offset: ${header.voxOffset}.`);
  }
  const affine = validateAffine(header.affine);
  const spatialUnitCode = header.xyztUnits & 7;
  if (spatialUnitCode > 3) {
    throw new Error(`Unsupported NIfTI spatial unit code: ${spatialUnitCode}.`);
  }
  const spatialScaleMm = SPATIAL_UNIT_MM[spatialUnitCode] ?? 1;
  const { data } = readNiftiFrames(raw, Float32Array);

  const colNorm = (j) => Math.hypot(affine[0][j], affine[1][j], affine[2][j]) * spatialScaleMm;
  const spacing = [colNorm(0), colNorm(1), colNorm(2)];
  const voxelVolMm3 = computeVoxelVolumeMm3(affine, header.xyztUnits);
  const headerLen = Math.max(352, Math.ceil(header.voxOffset));

  return {
    ndim,
    dims: [nx, ny, nz, nt],
    pixdim: header.pixDims.slice(0, 5),
    spacing,
    affine,
    xyztUnits: header.xyztUnits,
    spatialScaleMm,
    voxelVolMm3,
    qformCode: header.qformCode,
    sformCode: header.sformCode,
    headerBytes: raw.slice(0, Math.min(raw.byteLength, headerLen)),
    data,
  };
}

function buildSyntheticHeader(dims, affine, xyztUnits) {
  const is4D = dims.length >= 4 && dims[3] > 1;
  const [nx, ny, nz] = dims;
  const nt = is4D ? dims[3] : 1;
  const { qfac, pixdim, quatern, qoffset } = affineToQuaternion(affine);

  const headerBuf = createNiftiHeaderFromVolume({
    hdr: {
      dims: [is4D ? 4 : 3, nx, ny, nz, nt, 1, 1, 1],
      pixDims: [qfac, pixdim[0], pixdim[1], pixdim[2], 1, 1, 1, 1],
      affine,
      qform_code: 0,
      sform_code: 1,
    },
  });
  const bytes = new Uint8Array(headerBuf);
  const dv = new DataView(headerBuf);
  bytes[123] = xyztUnits;

  if (isOrthonormalAffine(affine)) {
    dv.setInt16(252, 1, true);
    dv.setFloat32(256, quatern[0], true);
    dv.setFloat32(260, quatern[1], true);
    dv.setFloat32(264, quatern[2], true);
    dv.setFloat32(268, qoffset[0], true);
    dv.setFloat32(272, qoffset[1], true);
    dv.setFloat32(276, qoffset[2], true);
  }
  return headerBuf;
}

/**
 * Write a 3D or 4D NIfTI-1 (.nii.gz) volume via shared NIfTI utilities, preserving
 * source header spatial metadata (sform, qform, xyzt_units) when `sourceHeader` is supplied.
 */
export function writeNiftiGz(
  data,
  dims,
  affine,
  { compress = true, descrip = 'TractSeg Neurodesk Webapp', sourceHeader = null, xyztUnits = 2 } = {},
) {
  const is4D = dims.length >= 4 && dims[3] > 1;
  const nx = dims[0];
  const ny = dims[1];
  const nz = dims[2];
  const nt = is4D ? dims[3] : 1;
  const outDims = is4D ? [nx, ny, nz, nt] : [nx, ny, nz];

  const typed =
    data instanceof Uint8Array || data instanceof Int16Array || data instanceof Float32Array
      ? data
      : Float32Array.from(data);

  let baseHeader;
  if (sourceHeader) {
    const src = sourceHeader instanceof Uint8Array ? sourceHeader : new Uint8Array(sourceHeader);
    const copy = src.slice();
    copy.fill(0, 148, 228);
    copy.set(new TextEncoder().encode(descrip.slice(0, 79)), 148);
    baseHeader = copy;
  } else {
    const validAffine = validateAffine(affine);
    const hdr = new Uint8Array(buildSyntheticHeader(outDims, validAffine, xyztUnits));
    hdr.fill(0, 148, 228);
    hdr.set(new TextEncoder().encode(descrip.slice(0, 79)), 148);
    baseHeader = hdr;
  }

  const niiBuf = createNiftiFromData(typed, baseHeader, {
    dims: outDims,
    clampCalMax: false,
  });
  const out = new Uint8Array(niiBuf);
  return compress ? gzipSync(out, { level: 3 }) : out;
}
