// Minimal NIfTI-1 reader/writer built on @neurodesk/nifti-io — mirrors
// crates/mp2rage-cli/src/nifti_io.rs (flat, first index fastest; 4D stacks t slowest).
import { decodeNiftiBuffer, gzipBytes, parseNiftiHeader } from '@neurodesk/nifti-io';

export async function gzip(u8) {
  return gzipBytes(u8);
}

/**
 * A volume's spatial grid in the header shape `sameVoxelGrid` compares:
 * NIfTI dims (dims[0] is the rank) and the affine as four rows.
 */
export function voxelGrid(volume) {
  const affine = Array.from(volume.affine);
  return {
    dims: [3, ...Array.from(volume.dims).slice(0, 3)],
    affine: [0, 4, 8, 12].map((start) => affine.slice(start, start + 4)),
  };
}

/** Parse a NIfTI-1 file (ArrayBuffer). Returns {data:Float32Array, dims:[..], affine:Float32Array(16)}. */
export async function readNifti(arrayBuffer) {
  const buf = await decodeNiftiBuffer(arrayBuffer);
  const dv = new DataView(buf);
  if (dv.getInt32(0, true) !== 348) throw new Error('unsupported/big-endian NIfTI (sizeof_hdr != 348)');
  const header = parseNiftiHeader(buf);
  const ndim = Math.max(0, header.dims[0]);
  const dims = [];
  for (let i = 1; i <= Math.min(ndim, 4); i += 1) dims.push(Math.max(1, header.dims[i]));
  while (dims.length < 3) dims.push(1);

  const datatype = header.datatype;
  const voxOffsetRaw = header.voxOffset;
  const voxOffset = Number.isFinite(voxOffsetRaw) && voxOffsetRaw >= 352 ? Math.trunc(voxOffsetRaw) : 352;
  const slope = header.sclSlope;
  const inter = header.sclInter;

  const affine = new Float32Array(16);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      affine[r * 4 + c] = header.affine[r][c];
    }
  }

  const n = dims.reduce((a, b) => a * b, 1);
  const bpv = { 16: 4, 64: 8, 4: 2, 512: 2, 8: 4, 2: 1, 256: 1 }[datatype];
  if (!bpv) throw new Error('unsupported datatype ' + datatype);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('invalid NIfTI dimensions');
  if (voxOffset + n * bpv > buf.byteLength) {
    throw new Error('NIfTI data is truncated or header dimensions are inconsistent with the file size');
  }
  const data = new Float32Array(n);
  const get = {
    16: (i) => dv.getFloat32(voxOffset + 4 * i, true),
    64: (i) => dv.getFloat64(voxOffset + 8 * i, true),
    4: (i) => dv.getInt16(voxOffset + 2 * i, true),
    512: (i) => dv.getUint16(voxOffset + 2 * i, true),
    8: (i) => dv.getInt32(voxOffset + 4 * i, true),
    2: (i) => dv.getUint8(voxOffset + i),
    256: (i) => dv.getInt8(voxOffset + i),
  }[datatype];
  for (let i = 0; i < n; i += 1) data[i] = get(i) * slope + inter;
  return { data, dims, affine };
}

/** Build an uncompressed .nii ArrayBuffer for a float32 volume (i fastest). */
export function writeNiftiF32(data, dims, affine) {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const buf = new ArrayBuffer(352 + n * 4);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(50, 1, true);
  dv.setInt16(52, 1, true);
  dv.setInt16(54, 1, true);
  dv.setInt16(70, 16, true); // float32
  dv.setInt16(72, 32, true);
  const vsize = (c) => Math.hypot(affine[c], affine[4 + c], affine[8 + c]);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, vsize(0), true);
  dv.setFloat32(84, vsize(1), true);
  dv.setFloat32(88, vsize(2), true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  dv.setInt16(252, 0, true);
  dv.setInt16(254, 2, true); // qform 0, sform aligned
  const bases = [280, 296, 312];
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      dv.setFloat32(bases[r] + 4 * c, affine[r * 4 + c], true);
    }
  }
  // magic "n+1\0"
  dv.setUint8(344, 0x6e);
  dv.setUint8(345, 0x2b);
  dv.setUint8(346, 0x31);
  dv.setUint8(347, 0);
  const out = new Float32Array(buf, 352, n);
  out.set(data);
  return buf;
}

/** Convenience: gzipped .nii bytes for download. */
export async function writeNiftiGz(data, dims, affine) {
  return gzip(new Uint8Array(writeNiftiF32(data, dims, affine)));
}
