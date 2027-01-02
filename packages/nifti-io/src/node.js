// Node-only zero-dependency NIfTI-1 3D/4D reader, 3D gzipped writer, and CLI path safety helpers.
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { affineDeterminant3, spatialUnitScaleMm } from './affine.js';
import {
  assertAlignedCompanion,
  assertAlignedInPlaneCompanion,
  parseStrictDecimal,
  validateIntegerLabels,
} from './companion.js';

export {
  assertAlignedCompanion,
  assertAlignedInPlaneCompanion,
  parseStrictDecimal,
  validateIntegerLabels,
};

/** Synchronously gunzip bytes if they begin with the gzip magic header (0x1f 0x8b). */
export function inflateIfGzip(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b ? new Uint8Array(gunzipSync(u8)) : u8;
}

export function gunzipBytesSync(bytes, options) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return new Uint8Array(gunzipSync(u8, options));
}

export function gzipBytesSync(bytes, options) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return gzipSync(u8, options);
}

function readHeaderTrSec(rawTr, xyztUnits, allowUncodedTr) {
  if (!Number.isFinite(rawTr) || rawTr <= 0) return null;
  const timeCode = xyztUnits & 0x38;
  if (timeCode === 8) return rawTr;
  if (timeCode === 16) return rawTr / 1000;
  if (timeCode === 24) return rawTr / 1e6;
  if (allowUncodedTr && timeCode === 0 && rawTr <= 30) return rawTr;
  return null;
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

/**
 * Synchronous Node NIfTI-1 3D/4D reader (accepts uncompressed or gzipped bytes).
 *
 * Options:
 * - `asFloat64`: return Float64Array voxels (default false -> Float32Array)
 * - `allowUnitless`: allow xyzt_units spatial code 0 (assumed mm; default false)
 * - `warnUnitless`: emit console.warn when assuming mm for spatial code 0 (default true)
 * - `requireCodedTransform`: require sform_code > 0 or qform_code > 0 and non-singular affine (default true)
 * - `strictMagic`: require exact `"n+1\0"` magic bytes (default false)
 * - `strictBitpix`: require `bitpix === bytesPer * 8` (default false)
 * - `strictVoxOffset`: require exact integer `voxOffset >= 352 && voxOffset < bytes.byteLength` (default true)
 * - `allowUncodedTr`: interpret uncoded `pixdim[4] <= 30` as seconds (default false)
 */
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

  const strictMagic = Boolean(options.strictMagic);
  if (strictMagic) {
    const magic = String.fromCharCode(bytes[344], bytes[345], bytes[346], bytes[347]);
    if (magic !== 'n+1\0') {
      if (magic === 'ni1\0') {
        throw new Error('Split NIfTI-1 (.hdr/.img, magic "ni1") is not supported; supply a single-file .nii or .nii.gz volume.');
      }
      throw new Error(`Invalid NIfTI-1 magic bytes (${JSON.stringify(magic)}); expected "n+1\\0".`);
    }
  }

  const ndim = view.getInt16(40, little);
  if (ndim < 3 || ndim > 7) {
    throw new Error(`Invalid NIfTI dimensionality ndim=${ndim}.`);
  }
  const nx = view.getInt16(42, little);
  const ny = view.getInt16(44, little);
  const nz = view.getInt16(46, little);
  const requireCodedTransform = options.requireCodedTransform ?? true;
  const ntRaw = ndim >= 4 ? view.getInt16(48, little) : 1;
  const nt = requireCodedTransform ? ntRaw : Math.max(1, ntRaw);
  if (nx < 1 || ny < 1 || nz < 1 || nt < 1) {
    throw new Error(`Invalid NIfTI dimensions: ndim=${ndim} (${nx}x${ny}x${nz}x${nt}).`);
  }
  for (let axis = 5; axis <= ndim; axis += 1) {
    const extra = view.getInt16(40 + axis * 2, little);
    if (requireCodedTransform ? extra !== 1 : extra > 1) {
      throw new Error(`Unsupported ${ndim}D NIfTI volume (dim[${axis}]=${extra}); only 3D/4D volumes are supported.`);
    }
  }

  const datatype = view.getInt16(70, little);
  const rawVoxOffset = view.getFloat32(108, little);
  const strictVoxOffset = options.strictVoxOffset ?? requireCodedTransform;
  let voxOffset;
  if (strictVoxOffset) {
    voxOffset = Math.trunc(rawVoxOffset);
    if (!Number.isFinite(rawVoxOffset) || rawVoxOffset !== voxOffset || voxOffset < 352 || voxOffset >= bytes.byteLength) {
      throw new Error(`Invalid NIfTI vox_offset (${rawVoxOffset}); expected an integer >= 352 within file bounds.`);
    }
  } else {
    voxOffset = Math.max(352, Math.trunc(rawVoxOffset));
  }

  const rawSlope = view.getFloat32(112, little);
  const rawInter = view.getFloat32(116, little);
  const useScale = Number.isFinite(rawSlope) && rawSlope !== 0;
  const slope = useScale ? rawSlope : 1;
  const inter = useScale && Number.isFinite(rawInter) ? rawInter : 0;

  const xyztUnits = bytes[123];
  const spatialCode = xyztUnits & 0x07;
  const allowUnitless = Boolean(options.allowUnitless);
  const requireCodedUnits = options.requireCodedUnits ?? requireCodedTransform;
  if (requireCodedUnits && !(spatialCode >= 1 && spatialCode <= 3) && !(allowUnitless && spatialCode === 0)) {
    throw new Error(`NIfTI header must declare coded spatial units (m, mm, or um; got xyzt_units=${xyztUnits}).`);
  }
  const assumedMillimetres = spatialCode === 0;
  const scaleMm = spatialUnitScaleMm(xyztUnits);
  const dxRaw = Math.abs(view.getFloat32(80, little)) || 1;
  const dyRaw = Math.abs(view.getFloat32(84, little)) || 1;
  const dzRaw = Math.abs(view.getFloat32(88, little)) || 1;
  const dx = dxRaw * scaleMm;
  const dy = dyRaw * scaleMm;
  const dz = dzRaw * scaleMm;
  const headerTrSec = readHeaderTrSec(view.getFloat32(92, little), xyztUnits, Boolean(options.allowUncodedTr));
  const { source: affineSource, affine } = extractAffineMm(view, little, dxRaw, dyRaw, dzRaw, scaleMm);
  if (requireCodedTransform && affineSource === 'fallback') {
    throw new Error('NIfTI header must declare a coded sform or qform spatial transform (sform_code > 0 or qform_code > 0).');
  }
  const affDet = Math.abs(affineDeterminant3(affine));
  if (requireCodedTransform && (affine.flat().some((v) => !Number.isFinite(v)) || !Number.isFinite(affDet) || affDet < 1e-12)) {
    throw new Error('NIfTI header contains an invalid or singular spatial transform.');
  }
  const voxelVolumeMm3 = affDet > 0 ? affDet : dx * dy * dz;

  const total = nx * ny * nz * nt;
  const asFloat64 = Boolean(options.asFloat64);
  const data = asFloat64 ? new Float64Array(total) : new Float32Array(total);
  const bytesPer = { 2: 1, 4: 2, 8: 4, 16: 4, 64: 8, 256: 1, 512: 2, 768: 4 }[datatype];
  if (!bytesPer) throw new Error(`Unsupported NIfTI datatype code ${datatype}.`);
  if (options.strictBitpix) {
    const bitpix = view.getInt16(72, little);
    if (bitpix !== bytesPer * 8) {
      throw new Error(`Inconsistent NIfTI header: datatype=${datatype} requires bitpix=${bytesPer * 8}, got bitpix=${bitpix}.`);
    }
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
    data[i] = useScale ? raw * slope + inter : raw;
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

  if (assumedMillimetres && options.warnUnitless !== false) {
    console.warn(`NIfTI spatial units are unspecified (xyzt_units=${xyztUnits}); assumed millimetres.`);
  }

  return {
    dims: [nx, ny, nz],
    frames: nt,
    pixDims: [dx, dy, dz],
    xyztUnits,
    assumedMillimetres,
    headerTrSec,
    voxelVolumeMm3,
    affine,
    data,
    headerTemplate,
  };
}

async function canonicalPath(p) {
  const abs = resolve(p);
  try {
    return await realpath(abs);
  } catch {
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

/** Verify that generated output artifacts and `--report` paths cannot overwrite inputs, sidecars, or directories. */
export async function assertSafeReportPath(reportPath, inputPaths, plannedOutputPaths) {
  const protectedRaw = [];
  for (const inp of (inputPaths || []).filter(Boolean)) {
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
  for (const out of (plannedOutputPaths || []).filter(Boolean)) {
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

function init3dHeaderBuf(dims, headerTemplate, datatype, bitpix, bytesPerVoxel, description) {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const buf = Buffer.alloc(352 + n * bytesPerVoxel);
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
  return buf;
}

export function writeNifti3dFloat32Gz(values, dims, headerTemplate, description = '') {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  if (values.length !== n) {
    throw new Error(`Expected ${n} voxels for ${dims.join('x')}, got ${values.length}.`);
  }
  const buf = init3dHeaderBuf(dims, headerTemplate, 16, 32, 4, description);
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
  const buf = init3dHeaderBuf(dims, headerTemplate, 2, 8, 1, description);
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
  if (maxVal > 2147483647) {
    throw new Error(`Label value ${maxVal} exceeds NIfTI signed INT32 maximum (2147483647).`);
  }
  const datatype = maxVal <= 65535 ? 512 : 8;
  const bitpix = datatype === 512 ? 16 : 32;
  const bpe = bitpix / 8;
  const buf = init3dHeaderBuf(dims, headerTemplate, datatype, bitpix, bpe, description);
  for (let i = 0; i < n; i += 1) {
    const raw = Math.round(values[i]);
    const v = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (datatype === 512) buf.writeUInt16LE(Math.min(65535, v), 352 + i * 2);
    else buf.writeInt32LE(v, 352 + i * 4);
  }
  return gzipSync(buf);
}
