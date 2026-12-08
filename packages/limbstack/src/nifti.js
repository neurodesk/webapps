import { gunzipSync, gzipSync } from "fflate";
import {
  isGzipped,
  parseNiftiHeader,
  readNiftiFrames,
} from "@neurodesk/webapp-components/file-io/nifti";

const NIFTI_HEADER_SIZE = 348;
const NIFTI_VOX_OFFSET = 352;
const SPATIAL_UNIT_MM = { 1: 1000, 2: 1, 3: 0.001 };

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

function mat4ToQuaternion(affine) {
  const colNorm = (c) => Math.hypot(affine[c], affine[4 + c], affine[8 + c]);
  const dx = colNorm(0) || 1;
  const dy = colNorm(1) || 1;
  const dz = colNorm(2) || 1;

  let r00 = affine[0] / dx;
  let r10 = affine[4] / dx;
  let r20 = affine[8] / dx;
  let r01 = affine[1] / dy;
  let r11 = affine[5] / dy;
  let r21 = affine[9] / dy;
  let r02 = affine[2] / dz;
  let r12 = affine[6] / dz;
  let r22 = affine[10] / dz;

  const det =
    r00 * (r11 * r22 - r12 * r21) -
    r01 * (r10 * r22 - r12 * r20) +
    r02 * (r10 * r21 - r11 * r20);

  let qfac = 1;
  if (det < 0) {
    qfac = -1;
    r02 = -r02;
    r12 = -r12;
    r22 = -r22;
  }

  let a;
  let b;
  let c;
  let d;
  const trace = r00 + r11 + r22 + 1;
  if (trace > 0.5) {
    a = 0.5 * Math.sqrt(trace);
    b = 0.25 * (r21 - r12) / a;
    c = 0.25 * (r02 - r20) / a;
    d = 0.25 * (r10 - r01) / a;
  } else {
    const xd = 1 + r00 - (r11 + r22);
    const yd = 1 + r11 - (r00 + r22);
    const zd = 1 + r22 - (r00 + r11);
    if (xd > 1) {
      b = 0.5 * Math.sqrt(xd);
      c = 0.25 * (r01 + r10) / b;
      d = 0.25 * (r02 + r20) / b;
      a = 0.25 * (r21 - r12) / b;
    } else if (yd > 1) {
      c = 0.5 * Math.sqrt(yd);
      b = 0.25 * (r01 + r10) / c;
      d = 0.25 * (r12 + r21) / c;
      a = 0.25 * (r02 - r20) / c;
    } else {
      d = 0.5 * Math.sqrt(Math.max(zd, 1e-12));
      b = 0.25 * (r02 + r20) / d;
      c = 0.25 * (r12 + r21) / d;
      a = 0.25 * (r10 - r01) / d;
    }
    if (a < 0) {
      b = -b;
      c = -c;
      d = -d;
    }
  }

  return {
    qfac,
    pixdim: [dx, dy, dz],
    quaternB: b,
    quaternC: c,
    quaternD: d,
    qoffsetX: affine[3],
    qoffsetY: affine[7],
    qoffsetZ: affine[11],
  };
}

/**
 * Parse a NIfTI-1 buffer (.nii or .nii.gz) into Float32 voxel data and a 4x4 voxel->RAS affine
 * using the shared `@neurodesk/webapp-components/file-io/nifti` parser.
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

  const q = mat4ToQuaternion(affine);
  view.setFloat32(76, q.qfac, true);
  view.setFloat32(80, q.pixdim[0], true);
  view.setFloat32(84, q.pixdim[1], true);
  view.setFloat32(88, q.pixdim[2], true);
  view.setFloat32(92, nt > 1 && Number.isFinite(pixdim4) && pixdim4 > 0 ? pixdim4 : 0, true);

  view.setFloat32(108, NIFTI_VOX_OFFSET, true);
  view.setFloat32(112, 1, true); // scl_slope
  view.setFloat32(116, 0, true); // scl_inter
  view.setUint8(123, nt > 1 && pixdim4 > 0 ? 10 : 2); // mm (+ seconds only if pixdim4 is known)

  const descEnc = new TextEncoder().encode(description.slice(0, 79));
  out.set(descEnc, 148);

  view.setInt16(252, 1, true); // qform_code = scanner_anat
  view.setInt16(254, 1, true); // sform_code = scanner_anat
  view.setFloat32(256, q.quaternB, true);
  view.setFloat32(260, q.quaternC, true);
  view.setFloat32(264, q.quaternD, true);
  view.setFloat32(268, q.qoffsetX, true);
  view.setFloat32(272, q.qoffsetY, true);
  view.setFloat32(276, q.qoffsetZ, true);

  // sform rows
  for (let c = 0; c < 4; c++) view.setFloat32(280 + c * 4, affine[c], true);
  for (let c = 0; c < 4; c++) view.setFloat32(296 + c * 4, affine[4 + c], true);
  for (let c = 0; c < 4; c++) view.setFloat32(312 + c * 4, affine[8 + c], true);

  // magic "n+1\0"
  out[344] = 0x6e;
  out[345] = 0x2b;
  out[346] = 0x31;
  out[347] = 0x00;

  for (let i = 0; i < totalVoxels; i++) {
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
