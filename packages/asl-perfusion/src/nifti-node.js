// Minimal zero-dependency NIfTI-1 3D/4D reader and 3D writer for portable Node CLI use.
import { gunzipSync, gzipSync } from 'node:zlib';

function inflateIfGzip(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b ? new Uint8Array(gunzipSync(u8)) : u8;
}

function spatialUnitScaleMm(xyztUnits) {
  const code = xyztUnits & 0x07;
  if (code === 1) return 1000; // meters -> mm
  if (code === 2) return 1; // mm -> mm
  if (code === 3) return 1e-3; // micrometers -> mm
  return 1; // 0 = unknown; assume mm
}

function readHeaderTrSec(rawTr, xyztUnits) {
  if (!Number.isFinite(rawTr) || rawTr <= 0) return null;
  const timeCode = xyztUnits & 0x38;
  if (timeCode === 8) return rawTr; // seconds
  if (timeCode === 16) return rawTr / 1000; // milliseconds
  if (timeCode === 24) return rawTr / 1e6; // microseconds
  if (timeCode === 0 && rawTr <= 30) return rawTr; // uncoded plausible seconds
  return null;
}

function det3(a) {
  return (
    a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) -
    a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) +
    a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0])
  );
}

function extractAffineMm(view, little, dxRaw, dyRaw, dzRaw, scaleMm) {
  const sformCode = view.getInt16(254, little);
  if (sformCode > 0) {
    return [
      [
        view.getFloat32(280, little) * scaleMm,
        view.getFloat32(284, little) * scaleMm,
        view.getFloat32(288, little) * scaleMm,
        view.getFloat32(292, little) * scaleMm,
      ],
      [
        view.getFloat32(296, little) * scaleMm,
        view.getFloat32(300, little) * scaleMm,
        view.getFloat32(304, little) * scaleMm,
        view.getFloat32(308, little) * scaleMm,
      ],
      [
        view.getFloat32(312, little) * scaleMm,
        view.getFloat32(316, little) * scaleMm,
        view.getFloat32(320, little) * scaleMm,
        view.getFloat32(324, little) * scaleMm,
      ],
      [0, 0, 0, 1],
    ];
  }
  const dx = dxRaw * scaleMm;
  const dy = dyRaw * scaleMm;
  const dz = dzRaw * scaleMm;
  const qformCode = view.getInt16(252, little);
  if (qformCode > 0) {
    const b = view.getFloat32(256, little);
    const c = view.getFloat32(260, little);
    const d = view.getFloat32(264, little);
    const a = Math.sqrt(Math.max(0, 1 - (b * b + c * c + d * d)));
    const qfac = view.getFloat32(76, little) < 0 ? -1 : 1;
    const ox = view.getFloat32(268, little) * scaleMm;
    const oy = view.getFloat32(272, little) * scaleMm;
    const oz = view.getFloat32(276, little) * scaleMm;
    return [
      [(a * a + b * b - c * c - d * d) * dx, 2 * (b * c - a * d) * dy, 2 * (b * d + a * c) * dz * qfac, ox],
      [2 * (b * c + a * d) * dx, (a * a + c * c - b * b - d * d) * dy, 2 * (c * d - a * b) * dz * qfac, oy],
      [2 * (b * d - a * c) * dx, 2 * (c * d + a * b) * dy, (a * a + d * d - b * b - c * c) * dz * qfac, oz],
      [0, 0, 0, 1],
    ];
  }
  return [
    [dx, 0, 0, 0],
    [0, dy, 0, 0],
    [0, 0, dz, 0],
    [0, 0, 0, 1],
  ];
}

export function readNifti4d(rawBytes, options = {}) {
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
  if (ndim < 3 || ndim > 7) {
    throw new Error(`Invalid NIfTI dimensionality ndim=${ndim}.`);
  }
  const nx = view.getInt16(42, little);
  const ny = view.getInt16(44, little);
  const nz = view.getInt16(46, little);
  const nt = ndim >= 4 ? Math.max(1, view.getInt16(48, little)) : 1;
  if (nx < 1 || ny < 1 || nz < 1) {
    throw new Error(`Invalid NIfTI dimensions: ndim=${ndim} (${nx}x${ny}x${nz}x${nt}).`);
  }
  for (let axis = 5; axis <= ndim; axis += 1) {
    const extra = view.getInt16(40 + axis * 2, little);
    if (extra > 1) {
      throw new Error(`Unsupported ${ndim}D NIfTI volume (dim[${axis}]=${extra}); only 3D/4D volumes are supported.`);
    }
  }

  const datatype = view.getInt16(70, little);
  const voxOffset = Math.max(352, Math.trunc(view.getFloat32(108, little)));
  const rawSlope = view.getFloat32(112, little);
  const rawInter = view.getFloat32(116, little);
  // NIfTI-1 spec: if scl_slope == 0 (or non-finite), ignore both scl_slope and scl_inter.
  const applyScale = Number.isFinite(rawSlope) && rawSlope !== 0;
  const slope = applyScale ? rawSlope : 1;
  const inter = applyScale && Number.isFinite(rawInter) ? rawInter : 0;

  const xyztUnits = bytes[123];
  const scaleMm = spatialUnitScaleMm(xyztUnits);
  const dxRaw = Math.abs(view.getFloat32(80, little)) || 1;
  const dyRaw = Math.abs(view.getFloat32(84, little)) || 1;
  const dzRaw = Math.abs(view.getFloat32(88, little)) || 1;
  const dtRaw = view.getFloat32(92, little);
  const affine = extractAffineMm(view, little, dxRaw, dyRaw, dzRaw, scaleMm);
  const dx = dxRaw * scaleMm;
  const dy = dyRaw * scaleMm;
  const dz = dzRaw * scaleMm;
  const detAbs = Math.abs(det3(affine));
  const voxelVolumeMm3 = detAbs > 0 ? detAbs : dx * dy * dz;
  const headerTrSec = readHeaderTrSec(dtRaw, xyztUnits);

  const total = nx * ny * nz * nt;
  const data = options.asFloat64 ? new Float64Array(total) : new Float32Array(total);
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
  for (let i = 0; i < total; i += 1) {
    const raw = readVal(i);
    data[i] = applyScale ? raw * slope + inter : raw;
  }

  const headerTemplate = Buffer.alloc(352);
  if (little) {
    headerTemplate.set(bytes.subarray(0, 348), 0);
  } else {
    headerTemplate.writeInt32LE(348, 0);
    for (let i = 0; i < 8; i += 1) headerTemplate.writeInt16LE(view.getInt16(40 + i * 2, false), 40 + i * 2);
    for (let i = 0; i < 8; i += 1) headerTemplate.writeFloatLE(view.getFloat32(76 + i * 4, false), 76 + i * 4);
    headerTemplate.writeUInt8(bytes[123], 123);
    headerTemplate.writeInt16LE(view.getInt16(252, false), 252);
    headerTemplate.writeInt16LE(view.getInt16(254, false), 254);
    for (let i = 0; i < 18; i += 1) headerTemplate.writeFloatLE(view.getFloat32(256 + i * 4, false), 256 + i * 4);
  }
  headerTemplate.write('n+1\u0000', 344, 'latin1');

  if ((xyztUnits & 0x07) === 0) {
    console.warn('NIfTI spatial units are unspecified (xyzt_units=' + xyztUnits + '); assumed millimetres.');
  }
  return {
    dims: [nx, ny, nz],
    frames: nt,
    pixDims: [dx, dy, dz],
    xyztUnits,
    headerTrSec,
    voxelVolumeMm3,
    affine,
    data,
    headerTemplate,
  };
}

export function assertAlignedCompanion(primary, companion, label = 'Companion volume', maxCornerErrorMm = 0.5) {
  if (companion.frames !== 1) {
    throw new Error(`${label} must be a 3D volume (got ${companion.frames} frames).`);
  }
  if (companion.dims.some((d, i) => d !== primary.dims[i])) {
    throw new Error(`${label} dimensions ${companion.dims.join('x')} do not match primary ${primary.dims.join('x')}.`);
  }
  const [nx, ny, nz] = primary.dims;
  const corners = [
    [0, 0, 0],
    [nx - 1, 0, 0],
    [0, ny - 1, 0],
    [0, 0, nz - 1],
    [nx - 1, ny - 1, 0],
    [nx - 1, 0, nz - 1],
    [0, ny - 1, nz - 1],
    [nx - 1, ny - 1, nz - 1],
  ];
  const a1 = primary.affine;
  const a2 = companion.affine;
  for (const [i, j, k] of corners) {
    let distSq = 0;
    for (let r = 0; r < 3; r += 1) {
      const p1 = a1[r][0] * i + a1[r][1] * j + a1[r][2] * k + a1[r][3];
      const p2 = a2[r][0] * i + a2[r][1] * j + a2[r][2] * k + a2[r][3];
      const diff = p1 - p2;
      if (!Number.isFinite(diff)) {
        throw new Error(`${label} has a non-finite spatial transform.`);
      }
      distSq += diff * diff;
    }
    const dist = Math.sqrt(distSq);
    if (dist > maxCornerErrorMm) {
      throw new Error(
        `${label} spatial grid is misaligned with primary image (corner displacement ${dist.toFixed(2)} mm > ${maxCornerErrorMm} mm).`,
      );
    }
  }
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
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(0, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeFloatLE(0, 116);
  buf.fill(0, 148, 228);
  buf.write(String(description).slice(0, 79), 148, 'ascii');
  buf.write('n+1\u0000', 344, 'latin1');

  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    buf.writeFloatLE(Number.isFinite(v) ? v : 0, 352 + i * 4);
  }
  return gzipSync(buf);
}

export function writeNifti3dUint8Gz(values, dims, headerTemplate, description = '') {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  if (values.length !== n) {
    throw new Error(`Expected ${n} voxels for ${dims.join('x')}, got ${values.length}.`);
  }
  const buf = Buffer.alloc(352 + n);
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
  buf.writeInt16LE(2, 70);
  buf.writeInt16LE(8, 72);
  buf.writeFloatLE(0, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeFloatLE(0, 116);
  buf.fill(0, 148, 228);
  buf.write(String(description).slice(0, 79), 148, 'ascii');
  buf.write('n+1\u0000', 344, 'latin1');

  for (let i = 0; i < n; i += 1) {
    const v = Math.round(values[i]);
    buf[352 + i] = Number.isFinite(v) ? Math.max(0, Math.min(255, v)) : 0;
  }
  return gzipSync(buf);
}

export function writeNifti3dLabelGz(values, dims, headerTemplate, description = '') {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  if (values.length !== n) {
    throw new Error(`Expected ${n} voxels for ${dims.join('x')}, got ${values.length}.`);
  }
  let maxVal = 0;
  for (let i = 0; i < n; i += 1) {
    const v = Math.round(values[i]);
    if (Number.isFinite(v) && v > maxVal) maxVal = v;
  }
  if (maxVal > 2147483647) {
    throw new Error(`Label value ${maxVal} exceeds NIfTI signed INT32 maximum (2147483647).`);
  }
  const datatype = maxVal <= 255 ? 2 : maxVal <= 65535 ? 512 : 8;
  const bitpix = datatype === 2 ? 8 : datatype === 512 ? 16 : 32;
  const bpe = bitpix / 8;
  const buf = Buffer.alloc(352 + n * bpe);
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
  buf.writeInt16LE(datatype, 70);
  buf.writeInt16LE(bitpix, 72);
  buf.writeFloatLE(0, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeFloatLE(0, 116);
  buf.fill(0, 148, 228);
  buf.write(String(description).slice(0, 79), 148, 'ascii');
  buf.write('n+1\u0000', 344, 'latin1');

  for (let i = 0; i < n; i += 1) {
    const raw = Math.round(values[i]);
    const v = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (datatype === 2) buf[352 + i] = Math.min(255, v);
    else if (datatype === 512) buf.writeUInt16LE(Math.min(65535, v), 352 + i * 2);
    else buf.writeInt32LE(v, 352 + i * 4);
  }
  return gzipSync(buf);
}
