// Minimal zero-dependency NIfTI-1 3D/4D reader and 3D Float32 writer for Node CLI use.
import { gunzipSync, gzipSync } from 'node:zlib';

function inflateIfGzip(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b ? new Uint8Array(gunzipSync(u8)) : u8;
}

export function readNifti4d(rawBytes) {
  const bytes = inflateIfGzip(rawBytes);
  if (bytes.byteLength < 352) throw new Error('NIfTI file is smaller than 352-byte header.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let little = true;
  let sizeofHdr = view.getInt32(0, true);
  if (sizeofHdr !== 348) {
    sizeofHdr = view.getInt32(0, false);
    if (sizeofHdr !== 348) throw new Error(`Unsupported NIfTI header size ${sizeofHdr} (only NIfTI-1 is supported).`);
    little = false;
  }

  const ndim = view.getInt16(40, little);
  const nx = view.getInt16(42, little);
  const ny = view.getInt16(44, little);
  const nz = view.getInt16(46, little);
  const nt = ndim >= 4 ? Math.max(1, view.getInt16(48, little)) : 1;
  if (ndim < 3 || nx < 1 || ny < 1 || nz < 1) {
    throw new Error(`Invalid NIfTI dimensions: ndim=${ndim} (${nx}x${ny}x${nz}x${nt}).`);
  }

  const datatype = view.getInt16(70, little);
  const voxOffset = Math.max(352, Math.trunc(view.getFloat32(108, little)));
  const rawSlope = view.getFloat32(112, little);
  const rawInter = view.getFloat32(116, little);
  const slope = Number.isFinite(rawSlope) && rawSlope !== 0 ? rawSlope : 1;
  const inter = Number.isFinite(rawInter) ? rawInter : 0;

  const dx = Math.abs(view.getFloat32(80, little)) || 1;
  const dy = Math.abs(view.getFloat32(84, little)) || 1;
  const dz = Math.abs(view.getFloat32(88, little)) || 1;

  const total = nx * ny * nz * nt;
  const data = new Float32Array(total);
  const readVal = (idx) => {
    switch (datatype) {
      case 2: return view.getUint8(voxOffset + idx);
      case 4: return view.getInt16(voxOffset + idx * 2, little);
      case 8: return view.getInt32(voxOffset + idx * 4, little);
      case 16: return view.getFloat32(voxOffset + idx * 4, little);
      case 64: return view.getFloat64(voxOffset + idx * 8, little);
      case 256: return view.getInt8(voxOffset + idx);
      case 512: return view.getUint16(voxOffset + idx * 2, little);
      case 768: return view.getUint32(voxOffset + idx * 4, little);
      default: throw new Error(`Unsupported NIfTI datatype ${datatype}.`);
    }
  };
  const bpe = datatype === 2 || datatype === 256 ? 1 : datatype === 4 || datatype === 512 ? 2 : datatype === 64 ? 8 : 4;
  if (voxOffset + total * bpe > bytes.byteLength) {
    throw new Error('Truncated NIfTI voxel payload.');
  }
  for (let i = 0; i < total; i++) {
    data[i] = readVal(i) * slope + inter;
  }

  // Copy canonical little-endian 348-byte template header for exact sform/qform preservation.
  const headerTemplate = Buffer.alloc(352);
  if (little) {
    headerTemplate.set(bytes.subarray(0, 348), 0);
  } else {
    headerTemplate.writeInt32LE(348, 0);
    for (let i = 0; i < 8; i++) headerTemplate.writeInt16LE(view.getInt16(40 + i * 2, false), 40 + i * 2);
    for (let i = 0; i < 8; i++) headerTemplate.writeFloatLE(view.getFloat32(76 + i * 4, false), 76 + i * 4);
    headerTemplate.writeUInt8(bytes[123], 123);
    headerTemplate.writeInt16LE(view.getInt16(252, false), 252);
    headerTemplate.writeInt16LE(view.getInt16(254, false), 254);
    for (let i = 0; i < 18; i++) headerTemplate.writeFloatLE(view.getFloat32(256 + i * 4, false), 256 + i * 4);
  }
  headerTemplate.write('n+1\0', 344, 'latin1');

  if ((bytes[123] & 0x07) === 0) {
    console.warn('NIfTI spatial units are unspecified (xyzt_units=' + bytes[123] + '); assumed millimetres.');
  }
  return {
    dims: [nx, ny, nz],
    frames: nt,
    pixDims: [dx, dy, dz],
    voxelVolumeMm3: dx * dy * dz,
    data,
    headerTemplate,
  };
}

export function writeNifti3dFloat32Gz(values, dims, headerTemplate, description = '') {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  if (values.length !== n) {
    throw new Error(`Expected ${n} voxels for ${dims.join('x')}, got ${values.length}.`);
  }
  const buf = Buffer.alloc(352 + n * 4);
  headerTemplate.copy(buf, 0, 0, 348);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(1, 48);
  buf.writeInt16LE(1, 50);
  buf.writeInt16LE(1, 52);
  buf.writeInt16LE(1, 54);
  buf.writeInt16LE(16, 70); // FLOAT32
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(0, 92); // pixdim[4] = 0 for 3D
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112); // scl_slope = 1
  buf.writeFloatLE(0, 116); // scl_inter = 0
  buf.fill(0, 148, 228);
  buf.write(String(description).slice(0, 79), 148, 'ascii');
  buf.write('n+1\0', 344, 'latin1');

  for (let i = 0; i < n; i++) {
    const v = values[i];
    buf.writeFloatLE(Number.isFinite(v) ? v : 0, 352 + i * 4);
  }
  return gzipSync(buf);
}
