// Self-contained, zero-dependency NIfTI-1 volumetric I/O, double-precision preprocessing,
// and 3D NIfTI map export for @neurodesk/samsrf (browser and Node).
import * as core from '../wasm/samsrf_wasm.js';
import { niiMapFileName } from './provenance.js';

const NIFTI1_HEADER_SIZE = 348;
const NIFTI1_VOX_OFFSET = 352;
const NIFTI2_HEADER_SIZE = 540;
const SPATIAL_UNIT_MM = { 1: 1000, 2: 1, 3: 0.001 };
const DEFAULT_MAX_UNMASKED_BYTES = 1024 * 1024 * 1024; // 1 GiB safety guard for unmasked 4D volumes
const VALID_CONVENTIONS = new Set(['samsrf-10.4', 'samsrfx-10.003']);

const DATATYPE_STRIDE = Object.freeze({
  2: 1,   // UINT8
  4: 2,   // INT16
  8: 4,   // INT32
  16: 4,  // FLOAT32
  64: 8,  // FLOAT64
  256: 1, // INT8
  512: 2, // UINT16
  768: 4, // UINT32
});

/** Whether a filename or path has a NIfTI extension (.nii or .nii.gz). */
export function isNiftiName(path) {
  return /\.nii(\.gz)?$/i.test(String(path ?? '').split(/[\\/]/).pop());
}

/** Whether a byte buffer begins with the gzip magic bytes (0x1f 0x8b). */
export function isGzipped(bytes) {
  const view = toUint8(bytes);
  return view.byteLength >= 2 && view[0] === 0x1f && view[1] === 0x8b;
}

function toUint8(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new Error('Expected a Uint8Array or ArrayBuffer.');
}

function toDataView(input) {
  const u8 = toUint8(input);
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

// Validation imports this module before pnpm install. Keep the stream reader self-contained.
async function readStreamPrefix(stream, maxBytes) {
  const reader = stream.getReader();
  const chunks = [];
  const prefix = new Uint8Array(NIFTI1_VOX_OFFSET);
  let limit = Infinity;
  let length = 0;
  try {
    while (length < maxBytes) {
      const { done, value } = await reader.read().catch(error => {
        if (error?.name === 'AbortError') throw error;
        throw new Error('Gzipped NIfTI is truncated or damaged. Get a fresh copy and try again.', { cause: error });
      });
      if (done) break;
      if (length < prefix.length && maxBytes > prefix.length) {
        prefix.set(value.subarray(0, prefix.length - length), length);
        if (length + value.length >= prefix.length) {
          const header = parseNiftiHeader(prefix);
          const count = header.dims.slice(1, header.rank + 1).reduce((n, dim) => n * Math.max(1, dim), 1);
          // As in the shared reader, allow one final 64 KiB block of padding.
          limit = header.voxOffset + count * voxelStride(header) + 64 * 1024;
          if (!Number.isSafeInteger(limit)) throw new Error('Invalid NIfTI size. Check the dimensions and voxel offset.');
        }
      }
      if (length + value.length > limit) {
        throw new Error('Decompressed NIfTI data exceeds the declared image size plus padding. Check the header or get a fresh copy.');
      }
      chunks.push(value);
      length += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Decompresses a `.nii.gz` buffer asynchronously (or returns uncompressed bytes as-is).
 * With `maxBytes` (e.g. 352), stops streaming once at least that many header bytes are decoded.
 */
export async function decompressNifti(input, { maxBytes = Infinity } = {}) {
  const bytes = toUint8(input);
  if (!isGzipped(bytes)) return bytes;
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Gzipped NIfTI decoding requires DecompressionStream.');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return readStreamPrefix(stream, maxBytes);
}

/** Multiplier converting NIfTI spatial units (`xyzt_units & 7`) to millimetres. */
export function spatialUnitToMm(xyztUnits = 2) {
  return SPATIAL_UNIT_MM[(xyztUnits ?? 2) & 7] ?? 1;
}

/**
 * Reads only the NIfTI-1 header from a browser `File` / `Blob` (streaming at most 352 decoded bytes
 * for gzipped files so large 4D runs can be sniffed instantaneously).
 */
export async function readNiftiHeaderFromFile(file) {
  const head = new Uint8Array(await file.slice(0, NIFTI1_VOX_OFFSET).arrayBuffer());
  if (!isGzipped(head)) return parseNiftiHeader(head);
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Gzipped NIfTI decoding requires DecompressionStream.');
  }
  const source = typeof file.stream === 'function' ? file.stream() : new Blob([await file.arrayBuffer()]).stream();
  const decoded = await readStreamPrefix(source.pipeThrough(new DecompressionStream('gzip')), NIFTI1_VOX_OFFSET);
  return parseNiftiHeader(decoded);
}

function bytesToBase64(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(text) {
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(text, 'base64'));
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function extractSformAffine(view, le) {
  return [
    [view.getFloat32(280, le), view.getFloat32(284, le), view.getFloat32(288, le), view.getFloat32(292, le)],
    [view.getFloat32(296, le), view.getFloat32(300, le), view.getFloat32(304, le), view.getFloat32(308, le)],
    [view.getFloat32(312, le), view.getFloat32(316, le), view.getFloat32(320, le), view.getFloat32(324, le)],
    [0, 0, 0, 1],
  ];
}

function extractQformAffine(view, le, pixDims) {
  let b = view.getFloat32(256, le);
  let c = view.getFloat32(260, le);
  let d = view.getFloat32(264, le);
  const qx = view.getFloat32(268, le);
  const qy = view.getFloat32(272, le);
  const qz = view.getFloat32(276, le);
  // Match nifti1_io.c (nifti_quatern_to_mat44): renormalise near-180 deg rotations where a^2 < 1e-7.
  let a = 1 - (b * b + c * c + d * d);
  if (a < 1e-7) {
    const norm = Math.sqrt(b * b + c * c + d * d);
    if (norm > 0) {
      const inv = 1 / norm;
      b *= inv;
      c *= inv;
      d *= inv;
    }
    a = 0;
  } else {
    a = Math.sqrt(a);
  }
  const qfac = pixDims[0] < 0 ? -1 : 1;
  const dx = pixDims[1] > 0 ? pixDims[1] : 1;
  const dy = pixDims[2] > 0 ? pixDims[2] : 1;
  const dz = (pixDims[3] > 0 ? pixDims[3] : 1) * qfac;
  return [
    [(a * a + b * b - c * c - d * d) * dx, (2 * (b * c - a * d)) * dy, (2 * (b * d + a * c)) * dz, qx],
    [(2 * (b * c + a * d)) * dx, (a * a + c * c - b * b - d * d) * dy, (2 * (c * d - a * b)) * dz, qy],
    [(2 * (b * d - a * c)) * dx, (2 * (c * d + a * b)) * dy, (a * a + d * d - b * b - c * c) * dz, qz],
    [0, 0, 0, 1],
  ];
}

/**
 * Builds a clean, canonical little-endian 352-byte NIfTI-1 header from a parsed header, preserving
 * spatial dimensions, pixdims, qform, sform and xyzt_units while stripping free-text/extensions.
 */
function buildCleanHeaderBytes(rawView, le, parsed) {
  const out = new Uint8Array(NIFTI1_VOX_OFFSET);
  const dst = new DataView(out.buffer);
  dst.setInt32(0, NIFTI1_HEADER_SIZE, true);
  dst.setInt16(40, 3, true); // 3D scalar output by default
  dst.setInt16(42, parsed.nx, true);
  dst.setInt16(44, parsed.ny, true);
  dst.setInt16(46, parsed.nz, true);
  for (let i = 4; i < 8; i += 1) dst.setInt16(40 + i * 2, 1, true);
  dst.setInt16(70, 16, true); // FLOAT32
  dst.setInt16(72, 32, true); // bitpix
  for (let i = 0; i < 8; i += 1) dst.setFloat32(76 + i * 4, i <= 3 ? parsed.pixDims[i] : 0, true);
  dst.setFloat32(108, NIFTI1_VOX_OFFSET, true); // vox_offset
  dst.setFloat32(112, 1, true); // scl_slope = 1 (identity)
  dst.setFloat32(116, 0, true); // scl_inter = 0
  dst.setUint8(123, parsed.xyztUnits & 7); // keep spatial units, clear temporal units for 3D map
  dst.setInt16(252, parsed.qformCode, true);
  dst.setInt16(254, parsed.sformCode, true);
  // Copy qform quaternion + qoffsets (256..280) and sform rows (280..328) in little-endian.
  for (let offset = 256; offset < 328; offset += 4) {
    dst.setFloat32(offset, rawView.getFloat32(offset, le), true);
  }
  out[344] = 0x6e; // 'n'
  out[345] = 0x2b; // '+'
  out[346] = 0x31; // '1'
  out[347] = 0x00;
  return out;
}

/**
 * Parses and validates a NIfTI-1 header from uncompressed bytes (at least 348 bytes).
 */
export function parseNiftiHeader(input) {
  const bytes = toUint8(input);
  if (bytes.byteLength < NIFTI1_HEADER_SIZE) {
    throw new Error('Input is too short to be a NIfTI-1 image.');
  }
  const view = toDataView(bytes);
  const leSize = view.getInt32(0, true);
  const beSize = view.getInt32(0, false);
  if (leSize === NIFTI2_HEADER_SIZE || beSize === NIFTI2_HEADER_SIZE) {
    throw new Error('NIfTI-2 images are not supported; convert to NIfTI-1.');
  }
  let littleEndian;
  if (leSize === NIFTI1_HEADER_SIZE) littleEndian = true;
  else if (beSize === NIFTI1_HEADER_SIZE) littleEndian = false;
  else throw new Error('Input is not a valid NIfTI-1 image.');

  const m0 = bytes[344];
  const m1 = bytes[345];
  const m2 = bytes[346];
  if (m0 === 0x6e && m1 === 0x69 && m2 === 0x31) {
    throw new Error('Split .hdr/.img NIfTI pairs (ni1) are not supported; use single-file .nii or .nii.gz.');
  }
  if (!(m0 === 0x6e && m1 === 0x2b && m2 === 0x31)) {
    throw new Error('Input is missing the NIfTI-1 single-file magic ("n+1").');
  }

  const dims = [];
  const pixDims = [];
  for (let i = 0; i < 8; i += 1) dims.push(view.getInt16(40 + i * 2, littleEndian));
  for (let i = 0; i < 8; i += 1) pixDims.push(view.getFloat32(76 + i * 4, littleEndian));
  const rank = dims[0];
  if (rank < 1 || rank > 7) throw new Error(`Invalid NIfTI dimensionality dim[0]=${rank}.`);
  const [nx, ny, nz] = [dims[1], dims[2], dims[3]];
  if (!(nx > 0 && ny > 0 && nz > 0)) {
    throw new Error(`Invalid NIfTI spatial dimensions (${nx}x${ny}x${nz}).`);
  }

  const datatype = view.getInt16(70, littleEndian);
  const bitpix = view.getInt16(72, littleEndian);
  const rawVoxOffset = view.getFloat32(108, littleEndian);
  const voxOffset = rawVoxOffset === 0 ? NIFTI1_VOX_OFFSET : rawVoxOffset;
  if (!Number.isInteger(voxOffset) || voxOffset < NIFTI1_VOX_OFFSET) {
    throw new Error(`Invalid NIfTI voxel offset (${rawVoxOffset}).`);
  }

  const rawSlope = view.getFloat32(112, littleEndian);
  const rawInter = view.getFloat32(116, littleEndian);
  const scaled = Number.isFinite(rawSlope) && rawSlope !== 0;
  const sclSlope = scaled ? rawSlope : 1;
  const sclInter = scaled && Number.isFinite(rawInter) ? rawInter : 0;

  const xyztUnits = view.getUint8(123);
  const qformCode = view.getInt16(252, littleEndian);
  const sformCode = view.getInt16(254, littleEndian);
  let affine;
  if (sformCode > 0) {
    affine = extractSformAffine(view, littleEndian);
  } else if (qformCode > 0) {
    affine = extractQformAffine(view, littleEndian, pixDims);
  } else {
    affine = [
      [Math.abs(pixDims[1]) || 1, 0, 0, 0],
      [0, Math.abs(pixDims[2]) || 1, 0, 0],
      [0, 0, Math.abs(pixDims[3]) || 1, 0],
      [0, 0, 0, 1],
    ];
  }

  const parsed = {
    littleEndian,
    rank,
    dims,
    nx,
    ny,
    nz,
    pixDims,
    datatype,
    bitpix,
    voxOffset,
    sclSlope,
    sclInter,
    xyztUnits,
    qformCode,
    sformCode,
    affine,
  };
  parsed.headerBytes = buildCleanHeaderBytes(view, littleEndian, parsed);
  return parsed;
}

/** Whether a parsed NIfTI header represents a 4D functional time series (dim[4] >= 2). */
export function isNiftiTimeSeries(header) {
  if (header.rank < 4 || header.dims[4] < 2) return false;
  for (let d = 5; d <= header.rank; d += 1) {
    if (header.dims[d] > 1) return false;
  }
  return true;
}

/** Whether a parsed NIfTI header represents a single 3D scalar volume (or singleton 4D). */
export function isNiftiVolume3D(header) {
  if (header.rank < 3) return false;
  for (let d = 4; d <= header.rank; d += 1) {
    if (header.dims[d] > 1) return false;
  }
  return true;
}

/**
 * Whether two NIfTI headers or volume descriptors place every voxel at the same physical location
 * in millimetres (checking all 8 grid corners, honoring xyzt_units).
 */
export function sameNiftiGrid(first, second, toleranceMm = 1e-3) {
  if (!first || !second) return false;
  const dimsA = Array.isArray(first.dims) && first.dims.length === 3 ? first.dims : first.dims?.slice(1, 4);
  const dimsB = Array.isArray(second.dims) && second.dims.length === 3 ? second.dims : second.dims?.slice(1, 4);
  if (!dimsA || !dimsB || dimsA.length !== 3 || dimsB.length !== 3) return false;
  for (let i = 0; i < 3; i += 1) {
    if (dimsA[i] !== dimsB[i]) return false;
  }
  if (!first.affine || !second.affine) return false;
  const scaleA = SPATIAL_UNIT_MM[(first.xyztUnits ?? 2) & 7] || 1;
  const scaleB = SPATIAL_UNIT_MM[(second.xyztUnits ?? 2) & 7] || 1;
  for (let corner = 0; corner < 8; corner += 1) {
    const v = [
      corner & 1 ? dimsA[0] - 1 : 0,
      corner & 2 ? dimsA[1] - 1 : 0,
      corner & 4 ? dimsA[2] - 1 : 0,
      1,
    ];
    for (let row = 0; row < 3; row += 1) {
      let aVal = 0;
      let bVal = 0;
      for (let col = 0; col < 4; col += 1) {
        aVal += first.affine[row][col] * v[col] * scaleA;
        bVal += second.affine[row][col] * v[col] * scaleB;
      }
      if (!Number.isFinite(aVal) || !Number.isFinite(bVal) || Math.abs(aVal - bVal) > toleranceMm) {
        return false;
      }
    }
  }
  return true;
}

/** Serializable volume geometry descriptor stored in provenance and lossless headers. */
export function volumeDescriptor(header) {
  return {
    dims: [header.nx, header.ny, header.nz],
    pixDims: [Math.abs(header.pixDims[1]) || 1, Math.abs(header.pixDims[2]) || 1, Math.abs(header.pixDims[3]) || 1],
    xyztUnits: header.xyztUnits & 7,
    qformCode: header.qformCode,
    sformCode: header.sformCode,
    affine: header.affine.map((row) => Array.from(row)),
    headerBase64: header.headerBytes ? bytesToBase64(header.headerBytes) : null,
  };
}

/** Validates and normalises a volume descriptor, verifying embedded headerBase64 agrees with dims/affine. */
export function validateVolumeDescriptor(volume) {
  if (!volume || typeof volume !== 'object' || Array.isArray(volume)) {
    throw new Error('Volume metadata must be an object.');
  }
  if (!Array.isArray(volume.dims) || volume.dims.length !== 3 || !volume.dims.every((n) => Number.isInteger(n) && n > 0)) {
    throw new Error('Volume metadata must provide positive integer dims [nx, ny, nz].');
  }
  if (!Array.isArray(volume.affine) || volume.affine.length !== 4
    || !volume.affine.every((row) => Array.isArray(row) && row.length === 4 && row.every(Number.isFinite))) {
    throw new Error('Volume metadata must provide a finite 4x4 affine matrix.');
  }
  if (!invertAffine(volume.affine)) {
    throw new Error('Volume metadata affine matrix is singular.');
  }
  const rawPix = volume.pixDims ?? volume.pixdim;
  const pixDims = Array.isArray(rawPix) && rawPix.length === 3 && rawPix.every((v) => Number.isFinite(v) && v > 0)
    ? [rawPix[0], rawPix[1], rawPix[2]]
    : [
      Math.hypot(volume.affine[0][0], volume.affine[1][0], volume.affine[2][0]) || 1,
      Math.hypot(volume.affine[0][1], volume.affine[1][1], volume.affine[2][1]) || 1,
      Math.hypot(volume.affine[0][2], volume.affine[1][2], volume.affine[2][2]) || 1,
    ];
  const normalized = {
    dims: [volume.dims[0], volume.dims[1], volume.dims[2]],
    pixDims,
    xyztUnits: Number.isInteger(volume.xyztUnits) ? volume.xyztUnits & 7 : 2,
    qformCode: Number.isInteger(volume.qformCode) ? volume.qformCode : 0,
    sformCode: Number.isInteger(volume.sformCode) ? volume.sformCode : 1,
    affine: volume.affine.map((row) => [row[0], row[1], row[2], row[3]]),
    headerBase64: typeof volume.headerBase64 === 'string' && volume.headerBase64.length > 0 ? volume.headerBase64 : null,
  };
  if (normalized.headerBase64) {
    const headerBytes = base64ToBytes(normalized.headerBase64);
    if (headerBytes.byteLength < NIFTI1_VOX_OFFSET) {
      throw new Error('Volume metadata headerBase64 is shorter than a 352-byte NIfTI-1 header.');
    }
    const parsed = parseNiftiHeader(headerBytes);
    if (!sameNiftiGrid(parsed, normalized)) {
      throw new Error('Volume metadata headerBase64 disagrees with stored dims or affine.');
    }
  }
  return normalized;
}

/**
 * Rebuilds a clean 352-byte NIfTI-1 header from a volume descriptor.
 * Pass `{ viewerSafe: true }` to emit a single authoritative sform with `qform_code = 0` so viewers
 * like NiiVue (which prefer qform when `qform_code > sform_code`) use the exact same affine as SamSrf.
 */
export function headerFromDescriptor(volume, { viewerSafe = false } = {}) {
  if (!volume?.dims || volume.dims.length !== 3) {
    throw new Error('Volume descriptor must provide 3D dims [nx, ny, nz].');
  }
  if (!viewerSafe && volume.headerBase64) {
    const bytes = base64ToBytes(volume.headerBase64);
    if (bytes.byteLength >= NIFTI1_VOX_OFFSET) return bytes.subarray(0, NIFTI1_VOX_OFFSET);
  }
  const [nx, ny, nz] = volume.dims;
  const pixDims = volume.pixDims ?? volume.pixdim ?? [1, 1, 1];
  const affine = volume.affine ?? [
    [pixDims[0] || 1, 0, 0, 0],
    [0, pixDims[1] || 1, 0, 0],
    [0, 0, pixDims[2] || 1, 0],
    [0, 0, 0, 1],
  ];
  const out = new Uint8Array(NIFTI1_VOX_OFFSET);
  const view = new DataView(out.buffer);
  view.setInt32(0, NIFTI1_HEADER_SIZE, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  for (let i = 4; i < 8; i += 1) view.setInt16(40 + i * 2, 1, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, pixDims[0] || 1, true);
  view.setFloat32(84, pixDims[1] || 1, true);
  view.setFloat32(88, pixDims[2] || 1, true);
  view.setFloat32(108, NIFTI1_VOX_OFFSET, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setUint8(123, (volume.xyztUnits ?? 2) & 7);
  view.setInt16(252, 0, true);
  view.setInt16(254, volume.sformCode > 0 ? volume.sformCode : 1, true);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      view.setFloat32(280 + (r * 4 + c) * 4, affine[r][c], true);
    }
  }
  out[344] = 0x6e;
  out[345] = 0x2b;
  out[346] = 0x31;
  out[347] = 0x00;
  return out;
}

/** 0-based native voxel index matching MATLAB/NIfTI column-major `x + nx * (y + ny * z)`. */
export function voxelToIndex(i, j, k, dims) {
  return i + dims[0] * (j + dims[1] * k);
}

/** Inverse of `voxelToIndex`: 0-based flat voxel index -> `[i, j, k]`. */
export function indexToVoxel(index, dims) {
  const [nx, ny] = dims;
  const i = index % nx;
  const rem = Math.floor(index / nx);
  const j = rem % ny;
  const k = Math.floor(rem / ny);
  return [i, j, k];
}

/** Native `[i, j, k]` -> physical world coordinates `[x, y, z]` via 4x4 affine. */
export function voxelToMm(i, j, k, affine) {
  return [
    affine[0][0] * i + affine[0][1] * j + affine[0][2] * k + affine[0][3],
    affine[1][0] * i + affine[1][1] * j + affine[1][2] * k + affine[1][3],
    affine[2][0] * i + affine[2][1] * j + affine[2][2] * k + affine[2][3],
  ];
}

/** Exact inverse of a 4x4 homogeneous affine matrix `[R t; 0 1]`, or null if singular. */
export function invertAffine(affine) {
  const a00 = affine[0][0]; const a01 = affine[0][1]; const a02 = affine[0][2]; const tx = affine[0][3];
  const a10 = affine[1][0]; const a11 = affine[1][1]; const a12 = affine[1][2]; const ty = affine[1][3];
  const a20 = affine[2][0]; const a21 = affine[2][1]; const a22 = affine[2][2]; const tz = affine[2][3];
  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const invDet = 1 / det;
  const r00 = c00 * invDet;
  const r01 = -(a01 * a22 - a02 * a21) * invDet;
  const r02 = (a01 * a12 - a02 * a11) * invDet;
  const r10 = c01 * invDet;
  const r11 = (a00 * a22 - a02 * a20) * invDet;
  const r12 = -(a00 * a12 - a02 * a10) * invDet;
  const r20 = c02 * invDet;
  const r21 = -(a00 * a21 - a01 * a20) * invDet;
  const r22 = (a00 * a11 - a01 * a10) * invDet;
  return [
    [r00, r01, r02, -(r00 * tx + r01 * ty + r02 * tz)],
    [r10, r11, r12, -(r10 * tx + r11 * ty + r12 * tz)],
    [r20, r21, r22, -(r20 * tx + r21 * ty + r22 * tz)],
    [0, 0, 0, 1],
  ];
}

/** Physical `[x, y, z]` mm -> nearest in-bounds native `[i, j, k]` voxel, or null if outside grid. */
export function mmToVoxel(mm, invAffine, dims) {
  if (!invAffine || !mm || mm.length < 3) return null;
  const [x, y, z] = mm;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  const i = Math.round(invAffine[0][0] * x + invAffine[0][1] * y + invAffine[0][2] * z + invAffine[0][3]) || 0;
  const j = Math.round(invAffine[1][0] * x + invAffine[1][1] * y + invAffine[1][2] * z + invAffine[1][3]) || 0;
  const k = Math.round(invAffine[2][0] * x + invAffine[2][1] * y + invAffine[2][2] * z + invAffine[2][3]) || 0;
  if (i < 0 || i >= dims[0] || j < 0 || j >= dims[1] || k < 0 || k >= dims[2]) return null;
  return [i, j, k];
}

function readRawVoxel(view, offset, index, datatype, le) {
  switch (datatype) {
    case 2: return view.getUint8(offset + index);
    case 4: return view.getInt16(offset + index * 2, le);
    case 8: return view.getInt32(offset + index * 4, le);
    case 16: return view.getFloat32(offset + index * 4, le);
    case 64: return view.getFloat64(offset + index * 8, le);
    case 256: return view.getInt8(offset + index);
    case 512: return view.getUint16(offset + index * 2, le);
    case 768: return view.getUint32(offset + index * 4, le);
    default: throw new Error(`Unsupported NIfTI datatype (${datatype}).`);
  }
}

function voxelStride(header) {
  const stride = DATATYPE_STRIDE[header.datatype];
  if (!stride) {
    throw new Error(`Unsupported NIfTI datatype (${header.datatype}); expected scalar integer or float data.`);
  }
  if (header.bitpix && header.bitpix !== stride * 8) {
    throw new Error(`NIfTI bitpix (${header.bitpix}) disagrees with datatype ${header.datatype}.`);
  }
  return stride;
}

function checkPayloadBounds(bytes, header, count) {
  const stride = voxelStride(header);
  const required = header.voxOffset + count * stride;
  if (!Number.isSafeInteger(required) || required > bytes.byteLength) {
    throw new Error(`Truncated NIfTI payload: expected at least ${required} bytes, got ${bytes.byteLength}.`);
  }
  return stride;
}

/**
 * Reads a 3D (or singleton-4D) NIfTI scalar map into float64 values in native voxel order.
 */
export function readNiftiScalar(uncompressedBytes) {
  const bytes = toUint8(uncompressedBytes);
  const header = parseNiftiHeader(bytes);
  if (!isNiftiVolume3D(header)) {
    throw new Error(`Expected a 3D scalar NIfTI volume, got shape ${header.dims.slice(1, header.rank + 1).join('x')}.`);
  }
  const total = header.nx * header.ny * header.nz;
  checkPayloadBounds(bytes, header, total);
  const view = toDataView(bytes);
  const data = new Float64Array(total);
  const { voxOffset, datatype, littleEndian, sclSlope, sclInter } = header;
  for (let i = 0; i < total; i += 1) {
    data[i] = readRawVoxel(view, voxOffset, i, datatype, littleEndian) * sclSlope + sclInter;
  }
  return { header, dims: [header.nx, header.ny, header.nz], data };
}

/**
 * Reads a 3D (or singleton-4D) NIfTI ROI mask, returning ascending 0-based native voxel indices
 * for every nonzero voxel (matching MATLAB `logical(mimg)`). Rejects NaN mask voxels and empty masks.
 */
export function readNiftiMask(uncompressedBytes) {
  const { header, dims, data } = readNiftiScalar(uncompressedBytes);
  const selected = [];
  for (let i = 0; i < data.length; i += 1) {
    const value = data[i];
    if (Number.isNaN(value)) {
      throw new Error('ROI mask contains NaN values; clean the mask before fitting.');
    }
    if (value !== 0) selected.push(i);
  }
  if (!selected.length) {
    throw new Error('ROI mask selects 0 voxels.');
  }
  return { header, dims, indices: Uint32Array.from(selected) };
}

/**
 * Reads a 4D functional NIfTI run directly into double-precision voxel-major courses for the
 * selected `maskIndices` (or all voxels when unmasked), plus the whole-volume temporal mean.
 */
export function readNiftiRun(uncompressedBytes, { maskIndices = null, computeMean = false, maxBytes = DEFAULT_MAX_UNMASKED_BYTES } = {}) {
  const bytes = toUint8(uncompressedBytes);
  const header = parseNiftiHeader(bytes);
  if (!isNiftiTimeSeries(header)) {
    throw new Error(`Expected a 4D functional NIfTI with at least 2 volumes, got shape ${header.dims.slice(1, header.rank + 1).join('x')}.`);
  }
  const volumes = header.dims[4];
  const totalVoxels = header.nx * header.ny * header.nz;
  checkPayloadBounds(bytes, header, totalVoxels * volumes);

  const kept = maskIndices ?? Uint32Array.from({ length: totalVoxels }, (_, i) => i);
  if (kept.length * volumes * 8 > maxBytes) {
    throw new Error(`Volume has ${totalVoxels.toLocaleString()} voxels x ${volumes} volumes; add a NIfTI ROI mask to restrict the analysis.`);
  }
  const view = toDataView(bytes);
  const { voxOffset, datatype, littleEndian, sclSlope, sclInter } = header;
  const courses = new Float64Array(kept.length * volumes);

  // Extract masked voxels in contiguous voxel-major layout: course(p)[t] = courses[p * volumes + t].
  for (let t = 0; t < volumes; t += 1) {
    const frameBase = t * totalVoxels;
    for (let p = 0; p < kept.length; p += 1) {
      const v = kept[p];
      courses[p * volumes + t] = readRawVoxel(view, voxOffset, frameBase + v, datatype, littleEndian) * sclSlope + sclInter;
    }
  }

  let mean = null;
  if (computeMean) {
    mean = new Float32Array(totalVoxels);
    const counts = new Uint32Array(totalVoxels);
    const sums = new Float64Array(totalVoxels);
    for (let t = 0; t < volumes; t += 1) {
      const frameBase = t * totalVoxels;
      for (let v = 0; v < totalVoxels; v += 1) {
        const val = readRawVoxel(view, voxOffset, frameBase + v, datatype, littleEndian) * sclSlope + sclInter;
        if (Number.isFinite(val)) {
          sums[v] += val;
          counts[v] += 1;
        }
      }
    }
    for (let v = 0; v < totalVoxels; v += 1) {
      mean[v] = counts[v] > 0 ? sums[v] / counts[v] : 0;
    }
  }

  return {
    header,
    dims: [header.nx, header.ny, header.nz],
    totalVoxels,
    volumes,
    kept,
    courses,
    mean,
  };
}

function checkMaskMatchesRun(runHeader, mask) {
  if (!mask) return;
  const runDims = [runHeader.nx, runHeader.ny, runHeader.nz];
  const maskDims = mask.dims ?? (mask.header ? [mask.header.nx, mask.header.ny, mask.header.nz] : null);
  if (maskDims && (maskDims[0] !== runDims[0] || maskDims[1] !== runDims[1] || maskDims[2] !== runDims[2])) {
    throw new Error(`ROI mask dimensions (${maskDims.join('x')}) do not match functional run dimensions (${runDims.join('x')}).`);
  }
  const maskHasTransform = mask.header && ((mask.header.sformCode ?? 0) > 0 || (mask.header.qformCode ?? 0) > 0);
  if (maskHasTransform && !sameNiftiGrid(runHeader, mask.header)) {
    throw new Error(`ROI mask affine or voxel spacing does not match functional run (${runDims.join('x')}).`);
  }
}

/**
 * Streaming volumetric NIfTI run accumulator so callers (especially browser workers) can decompress
 * and push one 4D run at a time, extract only ROI voxels, and let each decoded 4D buffer be garbage
 * collected before decoding the next run.
 *
 * Volumetric preprocessing runs double-precision per-voxel detrend/zscore and odd/even noise ceiling
 * under `Arithmetic_Reference = "current"`; other references are refused rather than silently mislabelled.
 */
export function createNiftiRunAccumulator({
  runCount,
  mask = null,
  normalise = 'zscore',
  combine = 'average',
  noiseCeiling = true,
  arithmeticReference = 'current',
  maxBytes = DEFAULT_MAX_UNMASKED_BYTES,
} = {}) {
  if (!Number.isInteger(runCount) || runCount < 1) {
    throw new Error('createNiftiRunAccumulator needs runCount >= 1.');
  }
  if (!['none', 'detrend', 'zscore'].includes(normalise)) {
    throw new Error(`Unknown normalisation ${JSON.stringify(normalise)}.`);
  }
  if (!['average', 'concatenate'].includes(combine)) {
    throw new Error(`Unknown combination ${JSON.stringify(combine)}.`);
  }
  if (arithmeticReference !== 'current') {
    throw new Error(`Volumetric NIfTI preprocessing supports only Arithmetic_Reference "current" (got ${JSON.stringify(arithmeticReference)}).`);
  }

  let pushed = 0;
  let finished = false;
  let firstHeader = null;
  let totalVoxels = 0;
  let runVolumes = 0;
  let kept = mask?.indices ?? null;
  let meanSum = null;
  let meanCount = null;
  let sum = null;
  let count = null;
  let oddSum = null;
  let oddCount = null;
  let evenSum = null;
  let evenCount = null;
  let concat = null;
  const wantCeiling = noiseCeiling && combine === 'average' && runCount >= 2;

  return {
    push(uncompressedBytes) {
      if (finished) throw new Error('NiftiRunAccumulator already finished.');
      if (pushed >= runCount) throw new Error(`Expected ${runCount} runs, received more.`);
      const bytes = toUint8(uncompressedBytes);
      const header = parseNiftiHeader(bytes);
      if (!isNiftiTimeSeries(header)) {
        throw new Error(`Expected a 4D functional NIfTI with at least 2 volumes, got shape ${header.dims.slice(1, header.rank + 1).join('x')}.`);
      }
      const dims = [header.nx, header.ny, header.nz];
      const nvox = header.nx * header.ny * header.nz;
      const vols = header.dims[4];
      if (pushed === 0) {
        checkMaskMatchesRun(header, mask);
        const keptLen = kept ? kept.length : nvox;
        const outputBytes = keptLen * vols * (combine === 'concatenate' ? runCount : 1) * 8;
        if (outputBytes > maxBytes) {
          throw new Error(`Volume has ${nvox.toLocaleString()} voxels x ${vols} volumes${combine === 'concatenate' ? ` x ${runCount} runs` : ''}; add a smaller NIfTI ROI mask${combine === 'concatenate' ? ' or average runs' : ''}.`);
        }
      } else {
        if (dims[0] !== firstHeader.nx || dims[1] !== firstHeader.ny || dims[2] !== firstHeader.nz) {
          throw new Error(`Run ${pushed + 1} dimensions (${dims.join('x')}) do not match the first run (${firstHeader.nx}x${firstHeader.ny}x${firstHeader.nz}).`);
        }
        if (!sameNiftiGrid(firstHeader, header)) {
          throw new Error(`Run ${pushed + 1} affine or voxel spacing does not match the first run (${dims.join('x')}).`);
        }
        if (vols !== runVolumes) {
          throw new Error(`Run ${pushed + 1} has ${vols} volumes, expected ${runVolumes}.`);
        }
      }

      const parsed = readNiftiRun(bytes, { maskIndices: kept, computeMean: true, maxBytes });
      if (pushed === 0) {
        firstHeader = parsed.header;
        totalVoxels = parsed.totalVoxels;
        runVolumes = parsed.volumes;
        kept = parsed.kept;
        meanSum = new Float64Array(totalVoxels);
        meanCount = new Uint32Array(totalVoxels);
        if (combine === 'average') {
          const len = kept.length * runVolumes;
          sum = new Float64Array(len);
          count = new Uint32Array(len);
          if (wantCeiling) {
            oddSum = new Float64Array(len);
            oddCount = new Uint32Array(len);
            evenSum = new Float64Array(len);
            evenCount = new Uint32Array(len);
          }
        } else {
          concat = new Float64Array(kept.length * runVolumes * runCount);
        }
      }

      // Accumulate whole-volume temporal mean across all runs for the viewer background.
      if (parsed.mean) {
        for (let v = 0; v < totalVoxels; v += 1) {
          const m = parsed.mean[v];
          if (Number.isFinite(m)) {
            meanSum[v] += m;
            meanCount[v] += 1;
          }
        }
      }

      const courses = parsed.courses;
      const isOdd = pushed % 2 === 0; // 1-based run 1, 3, 5...
      for (let p = 0; p < kept.length; p += 1) {
        let course = courses.subarray(p * runVolumes, (p + 1) * runVolumes);
        if (runVolumes > 1 && normalise !== 'none') {
          course = core.detrend(course);
          if (normalise === 'zscore') course = core.zscore(course);
        }
        if (combine === 'average') {
          const base = p * runVolumes;
          for (let t = 0; t < runVolumes; t += 1) {
            const val = course[t];
            if (!Number.isNaN(val)) {
              sum[base + t] += val;
              count[base + t] += 1;
              if (wantCeiling) {
                if (isOdd) {
                  oddSum[base + t] += val;
                  oddCount[base + t] += 1;
                } else {
                  evenSum[base + t] += val;
                  evenCount[base + t] += 1;
                }
              }
            }
          }
        } else {
          const dstBase = p * (runVolumes * runCount) + pushed * runVolumes;
          concat.set(course, dstBase);
        }
      }
      pushed += 1;
    },
    finish() {
      if (finished) throw new Error('NiftiRunAccumulator already finished.');
      if (pushed !== runCount) throw new Error(`Expected ${runCount} runs, got ${pushed}.`);
      finished = true;
      const mean = new Float32Array(totalVoxels);
      for (let v = 0; v < totalVoxels; v += 1) {
        mean[v] = meanCount[v] > 0 ? meanSum[v] / meanCount[v] : 0;
      }
      let data;
      let ceiling = null;
      let volumes;
      if (combine === 'average') {
        volumes = runVolumes;
        data = new Float64Array(kept.length * volumes);
        for (let i = 0; i < data.length; i += 1) {
          data[i] = count[i] > 0 ? sum[i] / count[i] : NaN;
        }
        if (wantCeiling) {
          ceiling = new Float64Array(kept.length);
          const oddBuf = new Float64Array(volumes);
          const evenBuf = new Float64Array(volumes);
          for (let p = 0; p < kept.length; p += 1) {
            const base = p * volumes;
            for (let t = 0; t < volumes; t += 1) {
              oddBuf[t] = oddCount[base + t] > 0 ? oddSum[base + t] / oddCount[base + t] : NaN;
              evenBuf[t] = evenCount[base + t] > 0 ? evenSum[base + t] / evenCount[base + t] : NaN;
            }
            ceiling[p] = core.noiseCeiling(oddBuf, evenBuf);
          }
        }
      } else {
        volumes = runVolumes * runCount;
        data = concat;
      }
      return {
        kept,
        totalVertices: totalVoxels,
        runs: runCount,
        volumes,
        vertices: kept.length,
        data,
        noiseCeiling: ceiling,
        globalSignal: null,
        arithmeticReference,
        volume: volumeDescriptor(firstHeader),
        mean,
      };
    },
  };
}

/**
 * Preprocesses one or more uncompressed 4D NIfTI runs in double precision (apply ROI mask ->
 * detrend/zscore per run -> average or concatenate -> odd/even Spearman-Brown noise ceiling),
 * using SamSrf's WASM `detrend`, `zscore`, and `noiseCeiling`.
 *
 * Accepts an iterable/array of uncompressed `Uint8Array` run buffers (or lazy `() => Uint8Array`
 * readers so only one 4D run resides in memory at a time).
 */
export function preprocessNiftiRuns(runSources, options = {}) {
  const list = Array.from(runSources);
  if (list.length === 0) throw new Error('preprocessNiftiRuns needs at least one run.');
  const accumulator = createNiftiRunAccumulator({ ...options, runCount: list.length });
  for (const source of list) {
    accumulator.push(typeof source === 'function' ? source() : source);
  }
  return accumulator.finish();
}

/**
 * Writes an uncompressed little-endian 3D float32 NIfTI-1 file (`scl_slope=1, scl_inter=0`),
 * preserving spatial orientation (qform/sform/pixdim/xyzt_units) from `headerOrDescriptor`.
 * Pass `{ viewerSafe: true }` for display-only volumes/overlays so NiiVue uses the exact same
 * authoritative sform transform as SamSrf even when the source header had `qform_code > sform_code`.
 */
export function writeFloat32Nifti(values, headerOrDescriptor, { viewerSafe = false } = {}) {
  const headerBytes = headerOrDescriptor instanceof Uint8Array
    ? headerOrDescriptor
    : (!viewerSafe && headerOrDescriptor?.headerBytes
      ? headerOrDescriptor.headerBytes
      : headerFromDescriptor(headerOrDescriptor, { viewerSafe }));
  const dims = headerOrDescriptor?.dims?.length === 3
    ? headerOrDescriptor.dims
    : [
      new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength).getInt16(42, true),
      new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength).getInt16(44, true),
      new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength).getInt16(46, true),
    ];
  const expected = dims[0] * dims[1] * dims[2];
  if (values.length !== expected) {
    throw new Error(`writeFloat32Nifti: expected ${expected} voxels for ${dims.join('x')}, got ${values.length}.`);
  }
  const out = new Uint8Array(NIFTI1_VOX_OFFSET + expected * 4);
  out.set(headerBytes.subarray(0, NIFTI1_VOX_OFFSET), 0);
  const view = new DataView(out.buffer);
  view.setInt32(0, NIFTI1_HEADER_SIZE, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, dims[0], true);
  view.setInt16(44, dims[1], true);
  view.setInt16(46, dims[2], true);
  for (let i = 4; i < 8; i += 1) view.setInt16(40 + i * 2, 1, true);
  view.setInt16(68, 0, true); // intent_code = 0 (scalar)
  view.setInt16(70, 16, true); // FLOAT32
  view.setInt16(72, 32, true); // bitpix
  view.setFloat32(108, NIFTI1_VOX_OFFSET, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setFloat32(124, 0, true); // cal_max
  view.setFloat32(128, 0, true); // cal_min
  out[344] = 0x6e;
  out[345] = 0x2b;
  out[346] = 0x31;
  out[347] = 0x00;
  out.fill(0, 348, NIFTI1_VOX_OFFSET);

  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < expected; i += 1) {
    const f = Math.fround(values[i]);
    view.setFloat32(NIFTI1_VOX_OFFSET + i * 4, f, true);
    if (Number.isFinite(f)) {
      if (f < min) min = f;
      if (f > max) max = f;
    }
  }
  if (Number.isFinite(min) && Number.isFinite(max)) {
    view.setFloat32(124, max, true);
    view.setFloat32(128, min, true);
  }
  return out;
}

/**
 * Exports every SamSrf map row (plus derived Polar and Eccentricity when `x0` is present) as
 * uncompressed 3D float32 NIfTI-1 files matching `exportGiis`'s naming convention with `.nii`.
 */
export function exportNiis({ values, vertices, data }, prefix, volume, selection = null, convention = 'samsrf-10.4') {
  if (!VALID_CONVENTIONS.has(convention)) {
    throw new Error(`Unknown export convention ${JSON.stringify(convention)}.`);
  }
  const headerBytes = headerFromDescriptor(volume);
  const selected = selection ? new Set(selection.map((name) => name.toLowerCase())) : null;
  const keep = (name) => !selected || selected.has(name.toLowerCase());
  const out = [];

  const derived = core.polarAndEccentricity(values, vertices, data, convention);
  if (derived) {
    if (keep('Polar')) {
      out.push({ name: niiMapFileName(prefix, 'Polar'), bytes: writeFloat32Nifti(derived.polar, { headerBytes, dims: volume.dims }) });
    }
    if (keep('Eccentricity')) {
      out.push({ name: niiMapFileName(prefix, 'Eccentricity'), bytes: writeFloat32Nifti(derived.eccentricity, { headerBytes, dims: volume.dims }) });
    }
  }
  values.forEach((row, index) => {
    if (!keep(row)) return;
    const slice = data.subarray(index * vertices, (index + 1) * vertices);
    out.push({ name: niiMapFileName(prefix, row), bytes: writeFloat32Nifti(slice, { headerBytes, dims: volume.dims }) });
  });
  return out;
}
