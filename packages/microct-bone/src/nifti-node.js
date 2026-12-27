// Minimal zero-dependency NIfTI-1 3D/4D reader, 3D writer, and CLI path safety helpers for portable Node CLI use.
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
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
  return 1; // 0 = unknown; assume mm only when allowUnitless is set
}

function readHeaderTrSec(rawTr, xyztUnits) {
  if (!Number.isFinite(rawTr) || rawTr <= 0) return null;
  const timeCode = xyztUnits & 0x38;
  if (timeCode === 8) return rawTr; // seconds
  if (timeCode === 16) return rawTr / 1000; // milliseconds
  if (timeCode === 24) return rawTr / 1e6; // microseconds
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
    return {
      source: 'sform',
      affine: [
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
      ],
    };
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
    return {
      source: 'qform',
      affine: [
        [(a * a + b * b - c * c - d * d) * dx, 2 * (b * c - a * d) * dy, 2 * (b * d + a * c) * dz * qfac, ox],
        [2 * (b * c + a * d) * dx, (a * a + c * c - b * b - d * d) * dy, 2 * (c * d - a * b) * dz * qfac, oy],
        [2 * (b * d - a * c) * dx, 2 * (c * d + a * b) * dy, (a * a + d * d - b * b - c * c) * dz * qfac, oz],
        [0, 0, 0, 1],
      ],
    };
  }
  return {
    source: 'fallback',
    affine: [
      [dx, 0, 0, 0],
      [0, dy, 0, 0],
      [0, 0, dz, 0],
      [0, 0, 0, 1],
    ],
  };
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

  const magic = String.fromCharCode(bytes[344], bytes[345], bytes[346], bytes[347]);
  if (magic !== 'n+1\0') {
    if (magic === 'ni1\0') {
      throw new Error('Split NIfTI-1 (.hdr/.img, magic "ni1") is not supported; supply a single-file .nii or .nii.gz volume.');
    }
    throw new Error(`Invalid NIfTI-1 magic bytes (${JSON.stringify(magic)}); expected "n+1\\0".`);
  }

  const ndim = view.getInt16(40, little);
  if (ndim < 3 || ndim > 7) {
    throw new Error(`Invalid NIfTI dimensionality ndim=${ndim}.`);
  }
  const nx = view.getInt16(42, little);
  const ny = view.getInt16(44, little);
  const nz = view.getInt16(46, little);
  const nt = ndim >= 4 ? view.getInt16(48, little) : 1;
  if (nx < 1 || ny < 1 || nz < 1 || nt < 1) {
    throw new Error(`Invalid NIfTI dimensions: ndim=${ndim} (${nx}x${ny}x${nz}x${nt}).`);
  }
  for (let axis = 5; axis <= ndim; axis += 1) {
    const extra = view.getInt16(40 + axis * 2, little);
    if (extra !== 1) {
      throw new Error(`Unsupported ${ndim}D NIfTI volume (dim[${axis}]=${extra}); only 3D/4D volumes are supported.`);
    }
  }

  const datatype = view.getInt16(70, little);
  const rawVoxOffset = view.getFloat32(108, little);
  const voxOffset = Math.trunc(rawVoxOffset);
  if (!Number.isFinite(rawVoxOffset) || rawVoxOffset !== voxOffset || voxOffset < 352 || voxOffset >= bytes.byteLength) {
    throw new Error(`Invalid NIfTI vox_offset (${rawVoxOffset}); expected an integer >= 352 within file bounds.`);
  }
  const rawSlope = view.getFloat32(112, little);
  const rawInter = view.getFloat32(116, little);
  // NIfTI-1 spec: scl_slope === 0 means no scaling (ignore scl_inter as well)
  const useScale = Number.isFinite(rawSlope) && rawSlope !== 0;
  const slope = useScale ? rawSlope : 1;
  const inter = useScale && Number.isFinite(rawInter) ? rawInter : 0;

  const xyztUnits = bytes[123];
  const spatialCode = xyztUnits & 0x07;
  const allowUnitless = Boolean(options.allowUnitless);
  if (!(spatialCode >= 1 && spatialCode <= 3) && !(allowUnitless && spatialCode === 0)) {
    throw new Error(`NIfTI header must declare coded spatial units (m, mm, or um; got xyzt_units=${xyztUnits}).`);
  }
  const scaleMm = spatialUnitScaleMm(xyztUnits);
  const dxRaw = Math.abs(view.getFloat32(80, little)) || 1;
  const dyRaw = Math.abs(view.getFloat32(84, little)) || 1;
  const dzRaw = Math.abs(view.getFloat32(88, little)) || 1;
  const dx = dxRaw * scaleMm;
  const dy = dyRaw * scaleMm;
  const dz = dzRaw * scaleMm;
  const headerTrSec = readHeaderTrSec(view.getFloat32(92, little), xyztUnits);
  const { source: affineSource, affine } = extractAffineMm(view, little, dxRaw, dyRaw, dzRaw, scaleMm);
  if (affineSource === 'fallback') {
    throw new Error('NIfTI header must declare a coded sform or qform spatial transform (sform_code > 0 or qform_code > 0).');
  }
  const affDet = Math.abs(det3(affine));
  if (affine.flat().some((v) => !Number.isFinite(v)) || !Number.isFinite(affDet) || affDet < 1e-12) {
    throw new Error('NIfTI header contains an invalid or singular spatial transform.');
  }
  const voxelVolumeMm3 = affDet;

  const total = nx * ny * nz * nt;
  const asFloat64 = Boolean(options.asFloat64);
  const data = asFloat64 ? new Float64Array(total) : new Float32Array(total);
  const bytesPer = { 2: 1, 4: 2, 8: 4, 16: 4, 64: 8, 256: 1, 512: 2, 768: 4 }[datatype];
  if (!bytesPer) throw new Error(`Unsupported NIfTI datatype code ${datatype}.`);
  const bitpix = view.getInt16(72, little);
  if (bitpix !== bytesPer * 8) {
    throw new Error(`Inconsistent NIfTI header: datatype=${datatype} requires bitpix=${bytesPer * 8}, got bitpix=${bitpix}.`);
  }
  if (voxOffset + total * bytesPer > bytes.byteLength) {
    throw new Error(`Truncated NIfTI data: expected ${voxOffset + total * bytesPer} bytes, got ${bytes.byteLength}.`);
  }

  for (let i = 0; i < total; i += 1) {
    const off = voxOffset + i * bytesPer;
    let raw;
    if (datatype === 2) raw = view.getUint8(off);
    else if (datatype === 4) raw = view.getInt16(off, little);
    else if (datatype === 8) raw = view.getInt32(off, little);
    else if (datatype === 16) raw = view.getFloat32(off, little);
    else if (datatype === 64) raw = view.getFloat64(off, little);
    else if (datatype === 256) raw = view.getInt8(off);
    else if (datatype === 512) raw = view.getUint16(off, little);
    else raw = view.getUint32(off, little);
    data[i] = raw * slope + inter;
  }

  const headerTemplate = Buffer.alloc(348);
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

export function assertAlignedCompanion(primary, companion, label = 'Companion volume', opts = {}) {
  const allowFrames = opts.allowFrames ?? '3d';
  const maxCornerErrorMm = opts.maxCornerErrorMm ?? 0.01;
  if (allowFrames === '3d' && companion.frames !== 1) {
    throw new Error(`${label} must be a 3D volume (got ${companion.frames} frames).`);
  }
  if (allowFrames === 'match' && companion.frames !== primary.frames) {
    throw new Error(`${label} frame count (${companion.frames}) does not match primary (${primary.frames}).`);
  }
  if (allowFrames === '3d-or-match' && companion.frames !== 1 && companion.frames !== primary.frames) {
    throw new Error(`${label} must be 3D or match primary frame count ${primary.frames} (got ${companion.frames}).`);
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
        `${label} spatial grid is misaligned with primary image (corner displacement ${dist.toFixed(4)} mm > ${maxCornerErrorMm} mm).`,
      );
    }
  }
}

export function validateIntegerLabels(data, label = 'ROI mask', maxLabel = 65535) {
  const out = new Uint16Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const v = data[i];
    if (!Number.isFinite(v) || v < 0 || v > maxLabel || Math.abs(v - Math.round(v)) > 1e-4) {
      throw new Error(`${label} must contain finite integer labels in 0..${maxLabel} (got ${v} at index ${i}).`);
    }
    out[i] = Math.round(v);
  }
  return out;
}

async function canonicalPath(p) {
  const abs = resolve(p);
  try {
    return await realpath(abs);
  } catch {
    // Handle dangling symlink whose target does not exist yet
    try {
      const st = await lstat(abs);
      if (st.isSymbolicLink()) {
        const target = await readlink(abs);
        return await canonicalPath(resolve(dirname(abs), target));
      }
    } catch {
      // File itself does not exist yet
    }
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(await canonicalPath(parent), basename(abs));
  }
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseStrictDecimal(raw, name) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || !STRICT_DECIMAL_RE.test(trimmed)) {
    throw new Error(`${name} must be a finite decimal number (got "${raw}").`);
  }
  const v = Number(trimmed);
  if (!Number.isFinite(v)) {
    throw new Error(`${name} must be finite (got "${raw}").`);
  }
  return v;
}

async function fileIdentity(p) {
  const canon = await canonicalPath(p);
  let inodeKey = null;
  let isDirectory = false;
  try {
    const st = await stat(canon);
    isDirectory = st.isDirectory();
    if (st.dev !== undefined && st.ino !== undefined) {
      inodeKey = `${st.dev}:${st.ino}`;
    }
  } catch {
    // Target does not exist yet
  }
  return { raw: p, canon, canonLower: canon.toLowerCase(), inodeKey, isDirectory };
}

function sameTarget(a, b) {
  if (a.canon === b.canon) return true;
  if (a.canonLower === b.canonLower) return true;
  if (a.inodeKey && b.inodeKey && a.inodeKey === b.inodeKey) return true;
  return false;
}

export async function assertSafeReportPath(reportPath, inputPaths, plannedOutputPaths) {
  const protectedRaw = [];
  for (const inp of inputPaths.filter(Boolean)) {
    protectedRaw.push(inp);
    const canonInp = await canonicalPath(inp);
    if (canonInp !== resolve(inp)) {
      protectedRaw.push(canonInp);
    }
    if (/\.nii(\.gz)?$/i.test(inp)) {
      protectedRaw.push(inp.replace(/\.nii(\.gz)?$/i, '.json'));
    }
    if (/\.nii(\.gz)?$/i.test(canonInp)) {
      protectedRaw.push(canonInp.replace(/\.nii(\.gz)?$/i, '.json'));
    }
  }
  const protectedIds = [];
  for (const p of protectedRaw) {
    protectedIds.push(await fileIdentity(p));
  }

  const outputIds = [];
  for (const out of plannedOutputPaths.filter(Boolean)) {
    const outId = await fileIdentity(out);
    for (const prot of protectedIds) {
      if (sameTarget(outId, prot)) {
        throw new Error(`Generated output artifact ${out} would overwrite input or sidecar file ${prot.raw}.`);
      }
    }
    outputIds.push(outId);
  }

  if (!reportPath) return;
  const reportId = await fileIdentity(reportPath);
  if (reportId.isDirectory) {
    throw new Error(`--report path ${reportPath} points to an existing directory.`);
  }
  for (const prot of protectedIds) {
    if (sameTarget(reportId, prot)) {
      throw new Error(`--report path ${reportPath} cannot overwrite input or sidecar file ${prot.raw}.`);
    }
  }
  for (const outId of outputIds) {
    if (sameTarget(reportId, outId)) {
      throw new Error(`--report path ${reportPath} collides with generated output artifact ${outId.raw}.`);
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
  if (maxVal <= 255) {
    return writeNifti3dUint8Gz(values, dims, headerTemplate, description);
  }
  const buf = Buffer.alloc(352 + n * 2);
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
  buf.writeInt16LE(512, 70);
  buf.writeInt16LE(16, 72);
  buf.writeFloatLE(0, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeFloatLE(0, 116);
  buf.fill(0, 148, 228);
  buf.write(String(description).slice(0, 79), 148, 'ascii');
  buf.write('n+1\u0000', 344, 'latin1');

  for (let i = 0; i < n; i += 1) {
    const v = Math.round(values[i]);
    buf.writeUInt16LE(Number.isFinite(v) ? Math.max(0, Math.min(65535, v)) : 0, 352 + i * 2);
  }
  return gzipSync(buf);
}
