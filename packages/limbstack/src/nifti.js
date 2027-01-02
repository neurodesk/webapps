import { gunzipSync, gzipSync } from "fflate";
import {
  SPATIAL_UNIT_MM,
  affineToQuaternion,
  isGzipped,
  parseNiftiHeader,
  readNiftiFrames,
} from "@neurodesk/nifti-io";

const NIFTI_HEADER_SIZE = 348;
const NIFTI_VOX_OFFSET = 352;

const DATATYPE_CODE = {
  uint8: 2,
  int16: 4,
  int32: 8,
  float32: 16,
  float64: 64,
  uint16: 512,
  uint32: 768,
};

const DATATYPE_BITPIX = {
  2: 8,
  4: 16,
  8: 32,
  16: 32,
  64: 64,
  512: 16,
  768: 32,
};

function flattenAffineMm(rows, xyztUnits) {
  const scaleMm = SPATIAL_UNIT_MM[xyztUnits & 0x07] ?? 1;
  return new Float64Array([
    rows[0][0] * scaleMm, rows[0][1] * scaleMm, rows[0][2] * scaleMm, rows[0][3] * scaleMm,
    rows[1][0] * scaleMm, rows[1][1] * scaleMm, rows[1][2] * scaleMm, rows[1][3] * scaleMm,
    rows[2][0] * scaleMm, rows[2][1] * scaleMm, rows[2][2] * scaleMm, rows[2][3] * scaleMm,
    0, 0, 0, 1,
  ]);
}

function unflattenAffine(flat) {
  return [
    [flat[0], flat[1], flat[2], flat[3]],
    [flat[4], flat[5], flat[6], flat[7]],
    [flat[8], flat[9], flat[10], flat[11]],
    [0, 0, 0, 1],
  ];
}

/**
 * Parse a NIfTI-1 buffer (.nii or .nii.gz) into Float32 voxel data and a 4x4 voxel->RAS affine
 * using `@neurodesk/nifti-io`.
 */
export function parseNiftiBuffer(input) {
  const rawBytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const bytes = isGzipped(rawBytes) ? gunzipSync(rawBytes) : rawBytes;
  const arrayBuf = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;

  const { data, header, dims, frames } = readNiftiFrames(arrayBuf, Float32Array);
  const scaleMm = SPATIAL_UNIT_MM[header.xyztUnits & 0x07] ?? 1;
  const affine = flattenAffineMm(header.affine, header.xyztUnits);
  const dx = (Math.abs(header.pixDims[1]) || 1) * scaleMm;
  const dy = (Math.abs(header.pixDims[2]) || 1) * scaleMm;
  const dz = (Math.abs(header.pixDims[3]) || 1) * scaleMm;
  const dt = Math.abs(header.pixDims[4]) || 0;
  const qfac = header.pixDims[0] < 0 ? -1 : 1;

  const descBytes = bytes.subarray(148, 228);
  const nullIdx = descBytes.indexOf(0);
  const description = new TextDecoder().decode(nullIdx >= 0 ? descBytes.subarray(0, nullIdx) : descBytes).trim();

  return {
    dims: frames > 1 ? [dims[0], dims[1], dims[2], frames] : [dims[0], dims[1], dims[2]],
    pixdim: [dx, dy, dz, dt],
    affine,
    qfac,
    datatype: header.datatype,
    sformCode: header.sformCode,
    qformCode: header.qformCode,
    description,
    data,
  };
}

/**
 * Parse only the NIfTI-1 header metadata without allocating or scaling the voxel payload.
 */
export function parseNiftiHeaderBuffer(input) {
  const rawBytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const bytes = isGzipped(rawBytes) ? gunzipSync(rawBytes) : rawBytes;
  const arrayBuf = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
  const header = parseNiftiHeader(arrayBuf);
  const scaleMm = SPATIAL_UNIT_MM[header.xyztUnits & 0x07] ?? 1;
  const nt = header.dims[0] >= 4 ? Math.max(1, header.dims[4]) : 1;
  return {
    dims: nt > 1 ? [header.nx, header.ny, header.nz, nt] : [header.nx, header.ny, header.nz],
    pixdim: [
      (Math.abs(header.pixDims[1]) || 1) * scaleMm,
      (Math.abs(header.pixDims[2]) || 1) * scaleMm,
      (Math.abs(header.pixDims[3]) || 1) * scaleMm,
      Math.abs(header.pixDims[4]) || 0,
    ],
    affine: flattenAffineMm(header.affine, header.xyztUnits),
    datatype: header.datatype,
    sformCode: header.sformCode,
    qformCode: header.qformCode,
  };
}

/**
 * Serialize a 3D or 4D volume to a NIfTI-1 (.nii or .nii.gz) buffer with synchronized sform and qform.
 */
export function writeNiftiBuffer({
  dims,
  affine,
  data,
  datatype = "float32",
  pixdim4 = 0,
  description = "LimbStack MRI",
  compress = true,
}) {
  const nx = dims[0];
  const ny = dims[1];
  const nz = dims[2];
  const nt = dims.length >= 4 && dims[3] > 1 ? dims[3] : 1;
  const ndim = nt > 1 ? 4 : 3;
  const totalVoxels = nx * ny * nz * nt;
  if (data.length !== totalVoxels) {
    throw new Error(`Data length ${data.length} does not match dims ${dims.join("x")}.`);
  }

  const code = DATATYPE_CODE[datatype];
  if (!code) throw new Error(`Unsupported output datatype: ${datatype}`);
  const bitpix = DATATYPE_BITPIX[code];
  const bytesPerVoxel = bitpix / 8;

  const out = new Uint8Array(NIFTI_VOX_OFFSET + totalVoxels * bytesPerVoxel);
  const view = new DataView(out.buffer);

  view.setInt32(0, NIFTI_HEADER_SIZE, true);
  view.setInt16(40, ndim, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, nt, true);
  view.setInt16(50, 1, true);
  view.setInt16(52, 1, true);
  view.setInt16(54, 1, true);

  view.setInt16(70, code, true);
  view.setInt16(72, bitpix, true);

  const q = affineToQuaternion(unflattenAffine(affine));
  view.setFloat32(76, q.qfac, true);
  view.setFloat32(80, q.pixdim[0], true);
  view.setFloat32(84, q.pixdim[1], true);
  view.setFloat32(88, q.pixdim[2], true);
  view.setFloat32(92, nt > 1 && Number.isFinite(pixdim4) && pixdim4 > 0 ? pixdim4 : 0, true);

  view.setFloat32(108, NIFTI_VOX_OFFSET, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setUint8(123, nt > 1 && pixdim4 > 0 ? 10 : 2);

  const descEnc = new TextEncoder().encode(description.slice(0, 79));
  out.set(descEnc, 148);

  view.setInt16(252, 1, true);
  view.setInt16(254, 1, true);
  view.setFloat32(256, q.quatern[0], true);
  view.setFloat32(260, q.quatern[1], true);
  view.setFloat32(264, q.quatern[2], true);
  view.setFloat32(268, q.qoffset[0], true);
  view.setFloat32(272, q.qoffset[1], true);
  view.setFloat32(276, q.qoffset[2], true);

  for (let c = 0; c < 4; c += 1) view.setFloat32(280 + c * 4, affine[c], true);
  for (let c = 0; c < 4; c += 1) view.setFloat32(296 + c * 4, affine[4 + c], true);
  for (let c = 0; c < 4; c += 1) view.setFloat32(312 + c * 4, affine[8 + c], true);

  out[344] = 0x6e;
  out[345] = 0x2b;
  out[346] = 0x31;
  out[347] = 0x00;

  for (let i = 0; i < totalVoxels; i += 1) {
    const off = NIFTI_VOX_OFFSET + i * bytesPerVoxel;
    const v = data[i];
    switch (code) {
      case 2: view.setUint8(off, Math.max(0, Math.min(255, Math.round(v)))); break;
      case 4: view.setInt16(off, Math.max(-32768, Math.min(32767, Math.round(v))), true); break;
      case 8: view.setInt32(off, Math.round(v), true); break;
      case 16: view.setFloat32(off, v, true); break;
      case 64: view.setFloat64(off, v, true); break;
      case 512: view.setUint16(off, Math.max(0, Math.min(65535, Math.round(v))), true); break;
      case 768: view.setUint32(off, Math.max(0, Math.round(v)), true); break;
      default: break;
    }
  }

  return compress ? gzipSync(out, { level: 6 }) : out;
}
