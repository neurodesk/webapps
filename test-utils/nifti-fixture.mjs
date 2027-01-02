// Minimal NIfTI-1 helpers for tests and the reference compute server.
import { gunzipSync, gzipSync } from 'node:zlib';

export const NIFTI_HEADER_BYTES = 352;

function toUint8Array(bytes) {
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Uint8Array.from(bytes);
}

export function isGzip(bytes) {
  const view = toUint8Array(bytes);
  return view.length > 2 && view[0] === 0x1f && view[1] === 0x8b;
}

export function decompressIfNeeded(bytes) {
  const view = toUint8Array(bytes);
  return isGzip(view) ? gunzipSync(view) : Buffer.from(view.buffer, view.byteOffset, view.byteLength);
}

/** True when the (possibly gzipped) bytes carry a NIfTI-1 magic string. */
export function isNifti1(bytes) {
  let header;
  try {
    header = decompressIfNeeded(bytes).subarray(0, NIFTI_HEADER_BYTES);
  } catch {
    return false;
  }
  if (header.length < NIFTI_HEADER_BYTES) return false;
  const magic = header.toString('latin1', 344, 347);
  return magic === 'n+1' || magic === 'ni1';
}

/** Parse the few header fields the reference server and volume reader need. */
export function parseHeader(buffer) {
  const header = buffer.subarray(0, NIFTI_HEADER_BYTES);
  const little = header.readInt32LE(0) === 348;
  const i16 = (offset) => (little ? header.readInt16LE(offset) : header.readInt16BE(offset));
  const f32 = (offset) => (little ? header.readFloatLE(offset) : header.readFloatBE(offset));
  const dims = [];
  for (let index = 0; index < 8; index += 1) dims.push(i16(40 + index * 2));
  const datatype = i16(70);
  const pixdim = [];
  for (let index = 0; index < 8; index += 1) pixdim.push(f32(76 + index * 4));
  const voxOffset = f32(108);
  const sclSlope = f32(112);
  const sclInter = f32(116);
  const xyztUnits = header[123];
  const qformCode = i16(252);
  const sformCode = i16(254);
  return {
    dims,
    datatype,
    pixdim,
    voxOffset: voxOffset || NIFTI_HEADER_BYTES,
    sclSlope,
    sclInter,
    xyztUnits,
    qformCode,
    sformCode,
    littleEndian: little,
  };
}

function readAffine(header, parsed) {
  const f32 = (offset) => (parsed.littleEndian ? header.readFloatLE(offset) : header.readFloatBE(offset));
  const unit = parsed.xyztUnits & 7;
  const scale = unit === 1 ? 1000 : unit === 3 ? 0.001 : 1;
  let rows;
  if (parsed.sformCode > 0) {
    rows = [0, 1, 2].map((row) => [0, 1, 2, 3].map((col) => f32(280 + row * 16 + col * 4) * scale));
  } else if (parsed.qformCode > 0) {
    const [b, c, d] = [f32(256), f32(260), f32(264)];
    const a = Math.sqrt(Math.max(0, 1 - (b * b + c * c + d * d)));
    const qfac = parsed.pixdim[0] < 0 ? -1 : 1;
    const rot = [
      [a * a + b * b - c * c - d * d, 2 * (b * c - a * d), 2 * (b * d + a * c)],
      [2 * (b * c + a * d), a * a + c * c - b * b - d * d, 2 * (c * d - a * b)],
      [2 * (b * d - a * c), 2 * (c * d + a * b), a * a + d * d - c * c - b * b],
    ];
    const pix = [parsed.pixdim[1], parsed.pixdim[2], parsed.pixdim[3] * qfac];
    const qoff = [f32(268), f32(272), f32(276)];
    rows = rot.map((row, r) => [
      row[0] * pix[0] * scale,
      row[1] * pix[1] * scale,
      row[2] * pix[2] * scale,
      qoff[r] * scale,
    ]);
  } else {
    rows = [
      [parsed.pixdim[1] * scale, 0, 0, 0],
      [0, parsed.pixdim[2] * scale, 0, 0],
      [0, 0, parsed.pixdim[3] * scale, 0],
    ];
  }
  return [...rows, [0, 0, 0, 1]];
}

const READERS = {
  2: (view, offset) => view.getUint8(offset),
  4: (view, offset, le) => view.getInt16(offset, le),
  8: (view, offset, le) => view.getInt32(offset, le),
  16: (view, offset, le) => view.getFloat32(offset, le),
  64: (view, offset, le) => view.getFloat64(offset, le),
  256: (view, offset) => view.getInt8(offset),
  512: (view, offset, le) => view.getUint16(offset, le),
  768: (view, offset, le) => view.getUint32(offset, le),
};
const SIZES = { 2: 1, 4: 2, 8: 4, 16: 4, 64: 8, 256: 1, 512: 2, 768: 4 };

/** Read a volume into a Float64Array (scaled) with its dims, 4x4 affine and raw header. */
export function readVolume(bytes) {
  const buffer = decompressIfNeeded(bytes);
  const header = parseHeader(buffer);
  const reader = READERS[header.datatype];
  const size = SIZES[header.datatype];
  if (!reader) throw new Error(`Unsupported NIfTI datatype ${header.datatype}`);
  const [, nx, ny, nz] = header.dims;
  const count = Math.max(1, nx) * Math.max(1, ny) * Math.max(1, nz);
  const view = new DataView(buffer.buffer, buffer.byteOffset + Math.round(header.voxOffset), count * size);
  const data = new Float64Array(count);
  const slope = header.sclSlope || 1;
  const intercept = header.sclSlope ? header.sclInter : 0;
  for (let index = 0; index < count; index += 1) {
    data[index] = reader(view, index * size, header.littleEndian) * slope + intercept;
  }
  const rawHeader = buffer.subarray(0, NIFTI_HEADER_BYTES);
  return { header: rawHeader, dims: [nx, ny, nz], data, affine: readAffine(rawHeader, header) };
}

/** Write a float32 gzipped NIfTI-1 using another volume's header. */
export function writeFloat32Volume(headerBytes, data) {
  const header = Buffer.from(headerBytes.subarray(0, NIFTI_HEADER_BYTES));
  header.writeInt16LE(16, 70);
  header.writeInt16LE(32, 72);
  header.writeFloatLE(NIFTI_HEADER_BYTES, 108);
  header.writeFloatLE(1, 112);
  header.writeFloatLE(0, 116);
  const body = Buffer.alloc(data.length * 4);
  for (let index = 0; index < data.length; index += 1) body.writeFloatLE(data[index], index * 4);
  return gzipSync(Buffer.concat([header, body]));
}

const DATATYPES = {
  uint8: { code: 2, bitpix: 8, bytes: 1, write: (buf, v, off) => buf.writeUInt8(v, off) },
  2: { code: 2, bitpix: 8, bytes: 1, write: (buf, v, off) => buf.writeUInt8(v, off) },
  int16: { code: 4, bitpix: 16, bytes: 2, write: (buf, v, off) => buf.writeInt16LE(v, off) },
  4: { code: 4, bitpix: 16, bytes: 2, write: (buf, v, off) => buf.writeInt16LE(v, off) },
  float32: { code: 16, bitpix: 32, bytes: 4, write: (buf, v, off) => buf.writeFloatLE(v, off) },
  16: { code: 16, bitpix: 32, bytes: 4, write: (buf, v, off) => buf.writeFloatLE(v, off) },
};

/**
 * Build a synthetic 3D or 4D NIfTI-1 buffer (gzipped unless `gzip: false`).
 * Supports `datatype` (`'float32'`, `'uint8'`, `'int16'` or NIfTI code),
 * explicit `data` array or `value(index, x, y, z, t)` callback, optional
 * `affine` (3x4 or 4x4), `origin`, `xyztUnits`, `qformCode`, and `sformCode`.
 */
export function syntheticNifti({
  dims = [4, 4, 4],
  spacing,
  datatype = 'float32',
  value = (index) => index,
  data = null,
  affine = null,
  origin = null,
  xyztUnits = 0,
  qformCode = 1,
  sformCode = 1,
  gzip = true,
} = {}) {
  const spec = DATATYPES[datatype];
  if (!spec) throw new Error(`Unsupported syntheticNifti datatype: ${datatype}`);
  const [nx, ny, nz, nt = 1] = dims;
  const ndim = dims.length >= 4 && nt > 1 ? 4 : 3;
  const resolvedSpacing = spacing ?? (affine
    ? [0, 1, 2].map((col) => Math.hypot(affine[0][col], affine[1][col], affine[2][col]))
    : [1, 1, 3]);
  const header = Buffer.alloc(NIFTI_HEADER_BYTES);
  header.writeInt32LE(348, 0);
  [ndim, nx, ny, nz, nt, 1, 1, 1].forEach((n, index) => header.writeInt16LE(n, 40 + index * 2));
  header.writeInt16LE(spec.code, 70);
  header.writeInt16LE(spec.bitpix, 72);
  [1, resolvedSpacing[0], resolvedSpacing[1], resolvedSpacing[2], 1, 1, 1, 1]
    .forEach((p, index) => header.writeFloatLE(p, 76 + index * 4));
  header.writeFloatLE(NIFTI_HEADER_BYTES, 108);
  header.writeFloatLE(1, 112);
  if (xyztUnits) header.writeUInt8(xyztUnits, 123);
  header.writeInt16LE(qformCode, 252);
  header.writeInt16LE(sformCode, 254);
  if (affine) {
    for (let row = 0; row < 3; row += 1) {
      for (let col = 0; col < 4; col += 1) {
        header.writeFloatLE(affine[row][col], 280 + row * 16 + col * 4);
      }
    }
  } else {
    header.writeFloatLE(resolvedSpacing[0], 280);
    header.writeFloatLE(resolvedSpacing[1], 300);
    header.writeFloatLE(resolvedSpacing[2], 320);
    if (origin) {
      header.writeFloatLE(origin[0], 292);
      header.writeFloatLE(origin[1], 308);
      header.writeFloatLE(origin[2], 324);
    }
  }
  header.write('n+1\0', 344, 'latin1');

  const count = nx * ny * nz * nt;
  const body = Buffer.alloc(count * spec.bytes);
  if (data) {
    for (let index = 0; index < count; index += 1) spec.write(body, data[index], index * spec.bytes);
  } else {
    let index = 0;
    for (let t = 0; t < nt; t += 1) {
      for (let z = 0; z < nz; z += 1) {
        for (let y = 0; y < ny; y += 1) {
          for (let x = 0; x < nx; x += 1) {
            spec.write(body, value(index, x, y, z, t), index * spec.bytes);
            index += 1;
          }
        }
      }
    }
  }
  const bytes = Buffer.concat([header, body]);
  return gzip ? gzipSync(bytes) : bytes;
}
