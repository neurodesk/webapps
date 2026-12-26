/**
 * Bounded 3D CBCT NIfTI-1 I/O, patient-space affine geometry, oblique & curved MPR,
 * tubular minimal-path centerline tracing, leak-guarded 3D region growing, and binary STL export.
 *
 * All byte, voxel, and inflation budgets are enforced BEFORE allocating volume buffers.
 */

export const MAX_NIFTI_FILE_BYTES = 128 * 1024 * 1024;
export const MAX_NIFTI_INFLATED_BYTES = 256 * 1024 * 1024;
export const MAX_VOLUME_VOXELS = 64_000_000;
export const MAX_STL_TRIANGLES = 1_500_000;

const NIFTI_HEADER_SIZE = 348;

const DATATYPE_INFO = Object.freeze({
  2: { name: 'UINT8', bytes: 1, read: (dv, o) => dv.getUint8(o) },
  4: { name: 'INT16', bytes: 2, read: (dv, o, le) => dv.getInt16(o, le) },
  8: { name: 'INT32', bytes: 4, read: (dv, o, le) => dv.getInt32(o, le) },
  16: { name: 'FLOAT32', bytes: 4, read: (dv, o, le) => dv.getFloat32(o, le) },
  64: { name: 'FLOAT64', bytes: 8, read: (dv, o, le) => dv.getFloat64(o, le) },
  256: { name: 'INT8', bytes: 1, read: (dv, o) => dv.getInt8(o) },
  512: { name: 'UINT16', bytes: 2, read: (dv, o, le) => dv.getUint16(o, le) },
  768: { name: 'UINT32', bytes: 4, read: (dv, o, le) => dv.getUint32(o, le) },
});

function checkAbort(signal) {
  if (signal && signal.aborted) {
    const err = new Error('Operation cancelled');
    err.name = 'AbortError';
    throw err;
  }
}

export function isGzipBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function assertNiftiFileSize(fileOrSize, maxBytes = MAX_NIFTI_FILE_BYTES) {
  const size = typeof fileOrSize === 'number' ? fileOrSize : fileOrSize?.size ?? fileOrSize?.byteLength;
  if (!Number.isFinite(size) || size < 0) {
    throw new Error('Invalid NIfTI file size.');
  }
  if (size === 0) {
    throw new Error('NIfTI file is empty.');
  }
  if (size > maxBytes) {
    throw new Error(
      `NIfTI file (${(size / (1024 * 1024)).toFixed(1)} MiB) exceeds the ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB safety limit.`,
    );
  }
  return size;
}

export function assertTotalInputSize(files, maxBytes = MAX_NIFTI_FILE_BYTES) {
  const list = Array.from(files || []);
  let total = 0;
  for (const file of list) {
    const size = file?.size ?? file?.byteLength ?? 0;
    if (!Number.isFinite(size) || size < 0) {
      throw new Error('Invalid input file size.');
    }
    total += size;
    if (total > maxBytes) {
      throw new Error(
        `Input selection (${(total / (1024 * 1024)).toFixed(1)} MiB) exceeds the ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB safety limit.`,
      );
    }
  }
  if (total === 0) {
    throw new Error('Selected input is empty.');
  }
  return total;
}

function parseNiftiHeaderDims(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < NIFTI_HEADER_SIZE) {
    return null;
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, NIFTI_HEADER_SIZE);
  let littleEndian;
  if (dv.getInt32(0, true) === NIFTI_HEADER_SIZE) {
    littleEndian = true;
  } else if (dv.getInt32(0, false) === NIFTI_HEADER_SIZE) {
    littleEndian = false;
  } else {
    return null;
  }
  const ndim = dv.getInt16(40, littleEndian);
  if (ndim < 2 || ndim > 7) {
    return null;
  }
  const nx = dv.getInt16(42, littleEndian);
  const ny = dv.getInt16(44, littleEndian);
  const nz = ndim >= 3 ? dv.getInt16(46, littleEndian) : 1;
  if (nx <= 0 || ny <= 0 || nz <= 0) {
    return null;
  }
  return [nx, ny, nz];
}

async function gunzipHeaderPrefix(bytes, minBytes = NIFTI_HEADER_SIZE) {
  if (typeof DecompressionStream !== 'function') {
    return null;
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  let stopped = false;

  const writePromise = (async () => {
    try {
      const chunkSize = 4096;
      for (let off = 0; off < bytes.byteLength; off += chunkSize) {
        if (stopped) break;
        await writer.write(bytes.subarray(off, Math.min(off + chunkSize, bytes.byteLength)));
      }
      if (!stopped) {
        await writer.close();
      }
    } catch {
      // Expected when the reader cancels early once the header prefix is collected.
    }
  })();

  const chunks = [];
  let total = 0;
  try {
    while (total < minBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // Truncated compressed tail is fine once minBytes uncompressed header bytes were read.
  } finally {
    stopped = true;
    await Promise.allSettled([
      reader.cancel().catch(() => {}),
      writer.abort().catch(() => {}),
    ]);
    reader.releaseLock();
    await writePromise.catch(() => {});
  }

  if (total < minBytes) {
    return null;
  }
  const out = new Uint8Array(minBytes);
  let cursor = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, minBytes - cursor);
    out.set(c.subarray(0, take), cursor);
    cursor += take;
    if (cursor >= minBytes) break;
  }
  return out;
}

/**
 * Inspect only the 348-byte NIfTI-1 header of a File, Blob, Uint8Array, or descriptor object
 * to obtain its [nx, ny, nz] dimensions without decoding the full voxel payload.
 */
export async function peekNiftiHeaderDims(entry) {
  if (!entry) {
    return null;
  }
  if (
    Array.isArray(entry.dims)
    && entry.dims.length >= 3
    && entry.dims.slice(0, 3).every((v) => Number.isFinite(v) && v > 0)
  ) {
    return [entry.dims[0], entry.dims[1], entry.dims[2]];
  }
  let head = null;
  if (entry instanceof Uint8Array) {
    head = entry.subarray(0, Math.min(entry.byteLength, 32768));
  } else if (typeof entry.slice === 'function') {
    const ab = await entry.slice(0, 32768).arrayBuffer();
    head = new Uint8Array(ab);
  } else if (typeof entry.arrayBuffer === 'function') {
    const ab = await entry.arrayBuffer();
    head = new Uint8Array(ab, 0, Math.min(ab.byteLength, 32768));
  }
  if (!head || head.byteLength < 2) {
    return null;
  }
  if (isGzipBytes(head)) {
    const inflated = await gunzipHeaderPrefix(head, NIFTI_HEADER_SIZE);
    return inflated ? parseNiftiHeaderDims(inflated) : null;
  }
  return parseNiftiHeaderDims(head);
}

/**
 * Require exactly one real 3D NIfTI volume from a file/DICOM conversion list.
 * When extra converted items are single- or few-slice localizer/scout images (min dim < minSlices)
 * and exactly one real 3D volume remains, returns that volume with a warning naming the ignored scout(s).
 * Refuses empty results or two or more real 3D volumes instead of silently dropping extra series.
 */
export async function selectSingleConvertedVolume(volumes, { minSlices = 8 } = {}) {
  const list = Array.from(volumes || []);
  if (list.length === 0) {
    throw new Error('dcm2niix did not produce a NIfTI volume.');
  }
  if (list.length === 1) {
    return { file: list[0], ignored: [], warning: null };
  }

  const inspected = await Promise.all(
    list.map(async (entry) => ({ entry, dims: await peekNiftiHeaderDims(entry) })),
  );
  const real = [];
  const scouts = [];
  for (const item of inspected) {
    const isScout = item.dims !== null && Math.min(item.dims[0], item.dims[1], item.dims[2]) < minSlices;
    if (isScout) {
      scouts.push(item);
    } else {
      real.push(item);
    }
  }

  if (real.length === 1 && scouts.length > 0) {
    const chosen = real[0];
    const ignoredDesc = scouts
      .map((s) => `${s.entry?.name || 'unnamed'} (${s.dims.join('×')})`)
      .join(', ');
    const chosenName = chosen.entry?.name || 'unnamed';
    const chosenDims = chosen.dims ? ` (${chosen.dims.join('×')})` : '';
    const warning = `Ignored ${scouts.length === 1 ? 'scout/localizer image' : `${scouts.length} scout/localizer images`} (${ignoredDesc}); loaded 3D volume "${chosenName}"${chosenDims}.`;
    return {
      file: chosen.entry,
      ignored: scouts.map((s) => s.entry),
      warning,
    };
  }

  const names = list.map((f) => f?.name || 'unnamed').join(', ');
  throw new Error(
    `Selection produced ${list.length} volumes (${names}); choose one NIfTI file or one DICOM series.`,
  );
}

/**
 * Bounded streaming gzip inflation using DecompressionStream('gzip').
 * Fails closed if DecompressionStream is unavailable or output exceeds maxBytes.
 */
export async function gunzipBounded(bytes, maxBytes = MAX_NIFTI_INFLATED_BYTES, signal = null) {
  checkAbort(signal);
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('Expected Uint8Array for gzip decompression.');
  }
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Browser DecompressionStream is required for bounded .nii.gz decompression.');
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  let aborted = false;
  const onAbort = () => {
    aborted = true;
    reader.cancel(new Error('Operation cancelled')).catch(() => {});
    writer.abort(new Error('Operation cancelled')).catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      checkAbort(signal);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const writePromise = (async () => {
    try {
      const chunkSize = 256 * 1024;
      for (let off = 0; off < bytes.byteLength; off += chunkSize) {
        if (aborted || (signal && signal.aborted)) {
          await writer.abort(new Error('Operation cancelled')).catch(() => {});
          return;
        }
        await writer.write(bytes.subarray(off, Math.min(off + chunkSize, bytes.byteLength)));
      }
      if (!aborted) {
        await writer.close();
      }
    } catch {
      // Reader surfaces cancellation or budget/stream failure.
    }
  })();

  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      checkAbort(signal);
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        aborted = true;
        await Promise.allSettled([
          reader.cancel(new Error('Inflation budget exceeded')),
          writer.abort(new Error('Inflation budget exceeded')),
        ]);
        throw new Error(
          `Decompressed NIfTI stream exceeds the ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB safety budget.`,
        );
      }
      chunks.push(value);
    }
    checkAbort(signal);
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    if (aborted) {
      await Promise.allSettled([
        reader.cancel(),
        writer.abort(),
      ]);
    }
    reader.releaseLock();
    await writePromise.catch(() => {});
  }

  const out = new Uint8Array(total);
  let cursor = 0;
  for (const c of chunks) {
    out.set(c, cursor);
    cursor += c.byteLength;
  }
  return out;
}

export async function gzipBytes(bytes) {
  if (typeof CompressionStream !== 'function') {
    throw new Error('CompressionStream is unavailable in this environment.');
  }
  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  const writePromise = (async () => {
    await writer.write(bytes);
    await writer.close();
  })();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const c of chunks) {
    out.set(c, cursor);
    cursor += c.byteLength;
  }
  return out;
}

/** Invert a 4x4 row-major affine matrix (last row [0, 0, 0, 1]). Returns null if singular. */
export function invertAffine4x4(m) {
  const a00 = m[0];
  const a01 = m[1];
  const a02 = m[2];
  const tx = m[3];
  const a10 = m[4];
  const a11 = m[5];
  const a12 = m[6];
  const ty = m[7];
  const a20 = m[8];
  const a21 = m[9];
  const a22 = m[10];
  const tz = m[11];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return null;
  }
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
    r00, r01, r02, -(r00 * tx + r01 * ty + r02 * tz),
    r10, r11, r12, -(r10 * tx + r11 * ty + r12 * tz),
    r20, r21, r22, -(r20 * tx + r21 * ty + r22 * tz),
    0, 0, 0, 1,
  ];
}

function buildQformAffine(b, c, d, qx, qy, qz, pixdim, qfac) {
  const sq = Math.max(0, 1 - (b * b + c * c + d * d));
  const a = Math.sqrt(sq);
  const r00 = a * a + b * b - c * c - d * d;
  const r01 = 2 * (b * c - a * d);
  const r02 = 2 * (b * d + a * c);
  const r10 = 2 * (b * c + a * d);
  const r11 = a * a + c * c - b * b - d * d;
  const r12 = 2 * (c * d - a * b);
  const r20 = 2 * (b * d - a * c);
  const r21 = 2 * (c * d + a * b);
  const r22 = a * a + d * d - b * b - c * c;
  const sx = pixdim[0];
  const sy = pixdim[1];
  const sz = pixdim[2] * (qfac < 0 ? -1 : 1);
  return [
    r00 * sx, r01 * sy, r02 * sz, qx,
    r10 * sx, r11 * sy, r12 * sz, qy,
    r20 * sx, r21 * sy, r22 * sz, qz,
    0, 0, 0, 1,
  ];
}

/** Compute physical voxel spacing (mm) from columns of the 4x4 affine. */
export function spacingFromAffine(affine) {
  const sx = Math.hypot(affine[0], affine[4], affine[8]);
  const sy = Math.hypot(affine[1], affine[5], affine[9]);
  const sz = Math.hypot(affine[2], affine[6], affine[10]);
  return [sx, sy, sz];
}

export function voxelToWorld(affine, i, j, k) {
  return [
    affine[0] * i + affine[1] * j + affine[2] * k + affine[3],
    affine[4] * i + affine[5] * j + affine[6] * k + affine[7],
    affine[8] * i + affine[9] * j + affine[10] * k + affine[11],
  ];
}

export function worldToVoxel(invAffine, x, y, z) {
  return [
    invAffine[0] * x + invAffine[1] * y + invAffine[2] * z + invAffine[3],
    invAffine[4] * x + invAffine[5] * y + invAffine[6] * z + invAffine[7],
    invAffine[8] * x + invAffine[9] * y + invAffine[10] * z + invAffine[11],
  ];
}

export function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function add3(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function scale3(v, s) {
  return [v[0] * s, v[1] * s, v[2] * s];
}

export function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function norm3(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-12) return [0, 0, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

/**
 * Parse a NIfTI-1 (.nii or .nii.gz) buffer with strict pre-allocation bounds.
 */
export async function decodeNiftiVolume(inputBytes, options = {}) {
  const maxFileBytes = options.maxFileBytes ?? MAX_NIFTI_FILE_BYTES;
  const maxInflatedBytes = options.maxInflatedBytes ?? MAX_NIFTI_INFLATED_BYTES;
  const maxVoxels = options.maxVoxels ?? MAX_VOLUME_VOXELS;
  const signal = options.signal ?? null;

  checkAbort(signal);
  const raw = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  assertNiftiFileSize(raw.byteLength, maxFileBytes);

  const bytes = isGzipBytes(raw)
    ? await gunzipBounded(raw, maxInflatedBytes, signal)
    : raw;

  if (bytes.byteLength < NIFTI_HEADER_SIZE) {
    throw new Error('File is smaller than a 348-byte NIfTI-1 header.');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let littleEndian = true;
  const hdrLe = dv.getInt32(0, true);
  const hdrBe = dv.getInt32(0, false);
  if (hdrLe === NIFTI_HEADER_SIZE) {
    littleEndian = true;
  } else if (hdrBe === NIFTI_HEADER_SIZE) {
    littleEndian = false;
  } else {
    throw new Error('Unrecognized NIfTI-1 header (sizeof_hdr !== 348). Only NIfTI-1 .nii / .nii.gz volumes are supported.');
  }

  const magic = String.fromCharCode(bytes[344], bytes[345], bytes[346], bytes[347]);
  if (magic !== 'n+1\0' && magic !== 'ni1\0') {
    throw new Error('Invalid NIfTI-1 magic string.');
  }
  if (magic === 'ni1\0') {
    throw new Error('Split .hdr/.img NIfTI pairs are not supported; please provide a single-file .nii or .nii.gz volume.');
  }

  const ndim = dv.getInt16(40, littleEndian);
  if (ndim < 3 || ndim > 7) {
    throw new Error(`Unsupported NIfTI dimensionality (ndim=${ndim}); expected a 3D CBCT volume.`);
  }
  const nx = dv.getInt16(42, littleEndian);
  const ny = dv.getInt16(44, littleEndian);
  const nz = dv.getInt16(46, littleEndian);
  const nt = ndim >= 4 ? Math.max(1, dv.getInt16(48, littleEndian)) : 1;
  if (nx <= 0 || ny <= 0 || nz <= 0) {
    throw new Error(`Invalid NIfTI volume dimensions (${nx} x ${ny} x ${nz}).`);
  }
  const voxelCount = nx * ny * nz;
  if (voxelCount > maxVoxels) {
    throw new Error(`Volume voxel count (${voxelCount.toLocaleString()}) exceeds the ${maxVoxels.toLocaleString()} voxel limit.`);
  }

  const datatype = dv.getInt16(70, littleEndian);
  const dtInfo = DATATYPE_INFO[datatype];
  if (!dtInfo) {
    throw new Error(`Unsupported NIfTI datatype code ${datatype}.`);
  }
  const bitpix = dv.getInt16(72, littleEndian);
  if (bitpix !== dtInfo.bytes * 8) {
    throw new Error(
      `Invalid NIfTI header: bitpix (${bitpix}) does not match datatype ${dtInfo.name} (${dtInfo.bytes * 8} bits).`,
    );
  }

  const pixdim0 = dv.getFloat32(76, littleEndian);
  const px = dv.getFloat32(80, littleEndian);
  const py = dv.getFloat32(84, littleEndian);
  const pz = dv.getFloat32(88, littleEndian);
  const pixdim = [
    Number.isFinite(px) && px > 0 ? px : 1,
    Number.isFinite(py) && py > 0 ? py : 1,
    Number.isFinite(pz) && pz > 0 ? pz : 1,
  ];
  const warnings = [];
  if (!(Number.isFinite(px) && px > 0 && Number.isFinite(py) && py > 0 && Number.isFinite(pz) && pz > 0)) {
    warnings.push('NIfTI header had missing or non-positive pixdim values; defaulted invalid axes to 1.0 mm.');
  }
  if (nt > 1) {
    warnings.push(`4D NIfTI volume detected (${nt} frames); loaded frame 0.`);
  }

  const voxOffsetRaw = dv.getFloat32(108, littleEndian);
  if (!Number.isFinite(voxOffsetRaw) || voxOffsetRaw < 352) {
    throw new Error(
      `Invalid single-file NIfTI-1 vox_offset (${voxOffsetRaw}); n+1 files require vox_offset >= 352 bytes.`,
    );
  }
  const voxOffset = Math.floor(voxOffsetRaw);
  const requiredEnd = voxOffset + voxelCount * dtInfo.bytes;
  if (requiredEnd > bytes.byteLength) {
    throw new Error(`Truncated NIfTI voxel payload: expected ${requiredEnd} bytes, got ${bytes.byteLength}.`);
  }

  // Per NIfTI-1 spec (nifti1.h): if scl_slope == 0 (or non-finite), BOTH scl_slope
  // and scl_inter are ignored (no linear intensity scaling is applied).
  let sclSlope = dv.getFloat32(112, littleEndian);
  let sclInter = dv.getFloat32(116, littleEndian);
  if (!Number.isFinite(sclSlope) || sclSlope === 0) {
    sclSlope = 1;
    sclInter = 0;
  } else if (!Number.isFinite(sclInter)) {
    sclInter = 0;
  }

  const xyztUnits = bytes[123];
  const spatialUnits = xyztUnits & 0x07;
  let unitScaleMm = 1;
  if (spatialUnits === 1) {
    unitScaleMm = 1000;
  } else if (spatialUnits === 3) {
    unitScaleMm = 0.001;
  }

  const qformCode = dv.getInt16(252, littleEndian);
  const sformCode = dv.getInt16(254, littleEndian);

  let affine = null;
  let affineSource = 'pixdim-fallback';

  if (sformCode > 0) {
    const s = [];
    for (let r = 0; r < 3; r++) {
      const base = 280 + r * 16;
      s.push(
        dv.getFloat32(base, littleEndian) * unitScaleMm,
        dv.getFloat32(base + 4, littleEndian) * unitScaleMm,
        dv.getFloat32(base + 8, littleEndian) * unitScaleMm,
        dv.getFloat32(base + 12, littleEndian) * unitScaleMm,
      );
    }
    s.push(0, 0, 0, 1);
    if (s.every(Number.isFinite) && invertAffine4x4(s)) {
      affine = s;
      affineSource = 'sform';
    }
  }

  if (!affine && qformCode > 0) {
    const qb = dv.getFloat32(256, littleEndian);
    const qc = dv.getFloat32(260, littleEndian);
    const qd = dv.getFloat32(264, littleEndian);
    const qx = dv.getFloat32(268, littleEndian) * unitScaleMm;
    const qy = dv.getFloat32(272, littleEndian) * unitScaleMm;
    const qz = dv.getFloat32(276, littleEndian) * unitScaleMm;
    const scaledPix = [pixdim[0] * unitScaleMm, pixdim[1] * unitScaleMm, pixdim[2] * unitScaleMm];
    const q = buildQformAffine(qb, qc, qd, qx, qy, qz, scaledPix, pixdim0 < 0 ? -1 : 1);
    if (q.every(Number.isFinite) && invertAffine4x4(q)) {
      affine = q;
      affineSource = 'qform';
    }
  }

  if (!affine) {
    affine = [
      pixdim[0] * unitScaleMm, 0, 0, 0,
      0, pixdim[1] * unitScaleMm, 0, 0,
      0, 0, pixdim[2] * unitScaleMm, 0,
      0, 0, 0, 1,
    ];
  }

  const invAffine = invertAffine4x4(affine);
  if (!invAffine) {
    throw new Error('NIfTI affine matrix is singular and cannot be inverted.');
  }

  checkAbort(signal);
  const data = new Float32Array(voxelCount);
  let minVal = Infinity;
  let maxVal = -Infinity;
  let nanCount = 0;
  const stride = dtInfo.bytes;
  const readFn = dtInfo.read;
  for (let idx = 0; idx < voxelCount; idx++) {
    if ((idx & 0x3ffff) === 0) checkAbort(signal);
    const rawVal = readFn(dv, voxOffset + idx * stride, littleEndian);
    if (Number.isNaN(rawVal)) {
      data[idx] = Number.NaN;
      nanCount++;
      continue;
    }
    const scaled = rawVal * sclSlope + sclInter;
    const f32 = Math.fround(scaled);
    if (!Number.isFinite(f32)) {
      throw new Error(`NIfTI voxel value overflows finite Float32 range at index ${idx}.`);
    }
    data[idx] = f32;
    if (f32 < minVal) minVal = f32;
    if (f32 > maxVal) maxVal = f32;
  }
  if (nanCount > 0) {
    if (!Number.isFinite(minVal)) {
      throw new Error('NIfTI volume contains only NaN voxels.');
    }
    for (let idx = 0; idx < voxelCount; idx++) {
      if (Number.isNaN(data[idx])) {
        data[idx] = minVal;
      }
    }
    warnings.push(
      `Replaced ${nanCount.toLocaleString()} NaN voxel(s) with volume minimum (${minVal.toFixed(0)}).`,
    );
  }

  const spacing = spacingFromAffine(affine);
  let descrip = '';
  for (let i = 148; i < 228; i++) {
    if (bytes[i] === 0) break;
    descrip += String.fromCharCode(bytes[i]);
  }

  return {
    dims: [nx, ny, nz],
    spacing,
    voxelVolumeMm3: Math.abs(
      affine[0] * (affine[5] * affine[10] - affine[6] * affine[9])
      - affine[1] * (affine[4] * affine[10] - affine[6] * affine[8])
      + affine[2] * (affine[4] * affine[9] - affine[5] * affine[8]),
    ),
    affine,
    invAffine,
    affineSource,
    datatype: dtInfo.name,
    sclSlope,
    sclInter,
    minVal: Number.isFinite(minVal) ? minVal : 0,
    maxVal: Number.isFinite(maxVal) ? maxVal : 1,
    descrip: descrip.trim(),
    warnings,
    data,
  };
}

/**
 * Encode a 3D volume as a NIfTI-1 (.nii) Uint8Array (or .nii.gz via encodeNiftiGz).
 */
export function encodeNiftiVolume({
  dims,
  affine,
  data,
  datatype = 'INT16',
  descrip = 'Neurodesk Dental CBCT',
  sformCode = 1,
}) {
  const [nx, ny, nz] = dims;
  const voxelCount = nx * ny * nz;
  if (data.length !== voxelCount) {
    throw new Error(`Volume data length (${data.length}) does not match dims ${nx}x${ny}x${nz}.`);
  }
  const codeMap = { UINT8: 2, INT16: 4, FLOAT32: 16 };
  const bytesMap = { UINT8: 1, INT16: 2, FLOAT32: 4 };
  const dtCode = codeMap[datatype];
  const bpp = bytesMap[datatype];
  if (!dtCode) {
    throw new Error(`Unsupported export datatype: ${datatype}`);
  }

  const voxOffset = 352;
  const out = new Uint8Array(voxOffset + voxelCount * bpp);
  const dv = new DataView(out.buffer);
  const spacing = spacingFromAffine(affine);

  dv.setInt32(0, NIFTI_HEADER_SIZE, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(70, dtCode, true);
  dv.setInt16(72, bpp * 8, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, spacing[0], true);
  dv.setFloat32(84, spacing[1], true);
  dv.setFloat32(88, spacing[2], true);
  dv.setFloat32(108, voxOffset, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  out[123] = 2; // mm

  const descStr = String(descrip || '').slice(0, 79);
  for (let i = 0; i < descStr.length; i++) {
    out[148 + i] = descStr.charCodeAt(i) & 0x7f;
  }

  dv.setInt16(252, 0, true); // qform_code
  dv.setInt16(254, sformCode, true); // sform_code (1 = scanner anat, 0 = unknown/non-scanner)
  for (let r = 0; r < 3; r++) {
    const base = 280 + r * 16;
    dv.setFloat32(base, affine[r * 4], true);
    dv.setFloat32(base + 4, affine[r * 4 + 1], true);
    dv.setFloat32(base + 8, affine[r * 4 + 2], true);
    dv.setFloat32(base + 12, affine[r * 4 + 3], true);
  }
  out[344] = 0x6e; // 'n'
  out[345] = 0x2b; // '+'
  out[346] = 0x31; // '1'
  out[347] = 0x00;

  if (datatype === 'UINT8') {
    for (let i = 0; i < voxelCount; i++) {
      out[voxOffset + i] = Math.max(0, Math.min(255, Math.round(data[i])));
    }
  } else if (datatype === 'INT16') {
    for (let i = 0; i < voxelCount; i++) {
      dv.setInt16(voxOffset + i * 2, Math.max(-32768, Math.min(32767, Math.round(data[i]))), true);
    }
  } else {
    for (let i = 0; i < voxelCount; i++) {
      dv.setFloat32(voxOffset + i * 4, data[i], true);
    }
  }
  return out;
}

export async function encodeNiftiGz(spec) {
  const nii = encodeNiftiVolume(spec);
  return gzipBytes(nii);
}

/** Trilinear sampling in voxel coordinates (returns fillValue outside volume bounds, with boundary epsilon). */
export function sampleVolumeTrilinear(vol, fi, fj, fk, fillValue = -1000) {
  const [nx, ny, nz] = vol.dims;
  const eps = 1e-5;
  if (
    fi < -eps
    || fj < -eps
    || fk < -eps
    || fi > nx - 1 + eps
    || fj > ny - 1 + eps
    || fk > nz - 1 + eps
  ) {
    return fillValue;
  }
  const ci = Math.max(0, Math.min(nx - 1, fi));
  const cj = Math.max(0, Math.min(ny - 1, fj));
  const ck = Math.max(0, Math.min(nz - 1, fk));
  const i0 = Math.floor(ci);
  const j0 = Math.floor(cj);
  const k0 = Math.floor(ck);
  const i1 = Math.min(i0 + 1, nx - 1);
  const j1 = Math.min(j0 + 1, ny - 1);
  const k1 = Math.min(k0 + 1, nz - 1);
  const dx = ci - i0;
  const dy = cj - j0;
  const dz = ck - k0;

  const xy = nx * ny;
  const d = vol.data;
  const c000 = d[i0 + j0 * nx + k0 * xy];
  const c100 = d[i1 + j0 * nx + k0 * xy];
  const c010 = d[i0 + j1 * nx + k0 * xy];
  const c110 = d[i1 + j1 * nx + k0 * xy];
  const c001 = d[i0 + j0 * nx + k1 * xy];
  const c101 = d[i1 + j0 * nx + k1 * xy];
  const c011 = d[i0 + j1 * nx + k1 * xy];
  const c111 = d[i1 + j1 * nx + k1 * xy];

  const c00 = c000 * (1 - dx) + c100 * dx;
  const c10 = c010 * (1 - dx) + c110 * dx;
  const c01 = c001 * (1 - dx) + c101 * dx;
  const c11 = c011 * (1 - dx) + c111 * dx;
  const c0 = c00 * (1 - dy) + c10 * dy;
  const c1 = c01 * (1 - dy) + c11 * dy;
  return c0 * (1 - dz) + c1 * dz;
}

export function sampleVolumeWorld(vol, x, y, z, fillValue = -1000) {
  const [fi, fj, fk] = worldToVoxel(vol.invAffine, x, y, z);
  return sampleVolumeTrilinear(vol, fi, fj, fk, fillValue);
}

/**
 * Derive dominant anatomical orientation letters ({ neg, pos }) for a 3D RAS+ direction vector.
 * RAS+ convention: +X = Right (R), +Y = Anterior (A), +Z = Superior (S).
 */
export function axisOrientationLabels(vec) {
  const ax = Math.abs(vec[0]);
  const ay = Math.abs(vec[1]);
  const az = Math.abs(vec[2]);
  if (ax >= ay && ax >= az) {
    return vec[0] >= 0 ? { neg: 'L', pos: 'R' } : { neg: 'R', pos: 'L' };
  }
  if (ay >= az) {
    return vec[1] >= 0 ? { neg: 'P', pos: 'A' } : { neg: 'A', pos: 'P' };
  }
  return vec[2] >= 0 ? { neg: 'I', pos: 'S' } : { neg: 'S', pos: 'I' };
}

function isAffineLike(affine) {
  return (Array.isArray(affine) || ArrayBuffer.isView(affine)) && affine.length >= 12;
}

/**
 * Derive screen-edge anatomical orientation letters ({ left, right, top, bottom }) for a raw
 * orthogonal slice returned by `extractOrthoSlice(vol, plane, index)`.
 */
export function deriveOrthoOrientationLabels(affine, plane = 'axial') {
  if (!isAffineLike(affine)) {
    if (plane === 'coronal') return { left: 'L', right: 'R', top: 'S', bottom: 'I' };
    if (plane === 'sagittal') return { left: 'P', right: 'A', top: 'S', bottom: 'I' };
    return { left: 'L', right: 'R', top: 'A', bottom: 'P' };
  }
  const col0 = [affine[0], affine[4], affine[8]];
  const col1 = [affine[1], affine[5], affine[9]];
  const col2 = [affine[2], affine[6], affine[10]];
  let horiz;
  let vertUp;
  if (plane === 'coronal') {
    horiz = axisOrientationLabels(col0);
    vertUp = axisOrientationLabels(col2);
  } else if (plane === 'sagittal') {
    horiz = axisOrientationLabels(col1);
    vertUp = axisOrientationLabels(col2);
  } else {
    horiz = axisOrientationLabels(col0);
    vertUp = axisOrientationLabels(col1);
  }
  return {
    left: horiz.neg,
    right: horiz.pos,
    top: vertUp.pos,
    bottom: vertUp.neg,
  };
}

const AXIS_PERMUTATIONS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

/**
 * Map world RAS+ axes (R=0, A=1, S=2) bijectively to the closest array axes (0, 1, 2) and signs (+1/-1).
 */
export function resolveAnatomicalAxes(affine) {
  if (!isAffineLike(affine)) {
    return {
      r: { axis: 0, sign: 1 },
      a: { axis: 1, sign: 1 },
      s: { axis: 2, sign: 1 },
    };
  }
  const cols = [0, 1, 2].map((c) => {
    const v = [affine[c], affine[4 + c], affine[8 + c]];
    const len = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / len, v[1] / len, v[2] / len];
  });
  let bestPerm = AXIS_PERMUTATIONS[0];
  let bestScore = -1;
  for (const perm of AXIS_PERMUTATIONS) {
    const score = Math.abs(cols[perm[0]][0]) + Math.abs(cols[perm[1]][1]) + Math.abs(cols[perm[2]][2]);
    if (score > bestScore) {
      bestScore = score;
      bestPerm = perm;
    }
  }
  return {
    r: { axis: bestPerm[0], sign: cols[bestPerm[0]][0] >= 0 ? 1 : -1 },
    a: { axis: bestPerm[1], sign: cols[bestPerm[1]][1] >= 0 ? 1 : -1 },
    s: { axis: bestPerm[2], sign: cols[bestPerm[2]][2] >= 0 ? 1 : -1 },
  };
}

/**
 * Reorder a 3D volume's voxels via pure axis permutations and flips (no resampling)
 * so array axes (i, j, k) align with nearest world RAS+ (+X Right, +Y Anterior, +Z Superior),
 * updating dims, affine, invAffine, spacing, and handedness accordingly.
 */
export function canonicalizeVolumeToRas(vol) {
  if (!vol || !Array.isArray(vol.dims) || vol.dims.length < 3 || !isAffineLike(vol.affine)) {
    return vol;
  }
  const anat = resolveAnatomicalAxes(vol.affine);
  const perm = [anat.r.axis, anat.a.axis, anat.s.axis];
  const flip = [anat.r.sign < 0, anat.a.sign < 0, anat.s.sign < 0];
  if (perm[0] === 0 && perm[1] === 1 && perm[2] === 2 && !flip[0] && !flip[1] && !flip[2]) {
    return vol;
  }

  const [nx, ny, nz] = vol.dims;
  const origStrides = [1, nx, nx * ny];
  const newDims = [vol.dims[perm[0]], vol.dims[perm[1]], vol.dims[perm[2]]];
  const [cx, cy, cz] = newDims;
  const cPlane = cx * cy;

  const aff = vol.affine;
  const newAffine = [
    0, 0, 0, aff[3],
    0, 0, 0, aff[7],
    0, 0, 0, aff[11],
    0, 0, 0, 1,
  ];
  for (let c = 0; c < 3; c++) {
    const src = perm[c];
    const sign = flip[c] ? -1 : 1;
    const maxIdx = vol.dims[src] - 1;
    for (let r = 0; r < 3; r++) {
      const colVal = aff[r * 4 + src];
      newAffine[r * 4 + c] = sign * colVal;
      if (flip[c]) {
        newAffine[r * 4 + 3] += maxIdx * colVal;
      }
    }
  }

  const invAffine = invertAffine4x4(newAffine);
  if (!invAffine) {
    return vol;
  }
  const spacing = spacingFromAffine(newAffine);
  const det =
    newAffine[0] * (newAffine[5] * newAffine[10] - newAffine[6] * newAffine[9])
    - newAffine[1] * (newAffine[4] * newAffine[10] - newAffine[6] * newAffine[8])
    + newAffine[2] * (newAffine[4] * newAffine[9] - newAffine[5] * newAffine[8]);

  const srcData = vol.data;
  const Ctor = srcData?.constructor || Float32Array;
  const newData = new Ctor(srcData.length);
  const s0 = origStrides[perm[0]];
  const s1 = origStrides[perm[1]];
  const s2 = origStrides[perm[2]];
  const m0 = vol.dims[perm[0]] - 1;
  const m1 = vol.dims[perm[1]] - 1;
  const m2 = vol.dims[perm[2]] - 1;

  for (let k = 0; k < cz; k++) {
    const ok = (flip[2] ? m2 - k : k) * s2;
    const kBase = k * cPlane;
    for (let j = 0; j < cy; j++) {
      const oj = ok + (flip[1] ? m1 - j : j) * s1;
      const rowBase = kBase + j * cx;
      for (let i = 0; i < cx; i++) {
        const oi = oj + (flip[0] ? m0 - i : i) * s0;
        newData[rowBase + i] = srcData[oi];
      }
    }
  }

  return {
    ...vol,
    dims: newDims,
    spacing,
    handedness: Math.sign(det),
    affine: newAffine,
    invAffine,
    data: newData,
  };
}

/**
 * Extract an anatomical orthogonal slice aligned to world RAS+ planes regardless of voxel storage order.
 * - axial: slices along +S; left=L, right=R, top=A, bottom=P
 * - coronal: slices along +A; left=L, right=R, top=S, bottom=I
 * - sagittal: slices along +R; left=P, right=A, top=S, bottom=I
 */
export function extractAnatomicalSlice(vol, plane, index) {
  const anat = resolveAnatomicalAxes(vol.affine);
  let horiz;
  let vertUp;
  let depthSpec;
  let labels;
  if (plane === 'coronal') {
    horiz = anat.r;
    vertUp = anat.s;
    depthSpec = anat.a;
    labels = { left: 'L', right: 'R', top: 'S', bottom: 'I' };
  } else if (plane === 'sagittal') {
    horiz = anat.a;
    vertUp = anat.s;
    depthSpec = anat.r;
    labels = { left: 'P', right: 'A', top: 'S', bottom: 'I' };
  } else {
    horiz = anat.r;
    vertUp = anat.a;
    depthSpec = anat.s;
    labels = { left: 'L', right: 'R', top: 'A', bottom: 'P' };
  }

  const [nx, ny, nz] = vol.dims;
  const strides = [1, nx, nx * ny];
  const width = vol.dims[horiz.axis];
  const height = vol.dims[vertUp.axis];
  const depth = vol.dims[depthSpec.axis];
  const clampedIdx = Math.max(0, Math.min(depth - 1, Math.round(index)));
  const srcDepthCoord = depthSpec.sign > 0 ? clampedIdx : (depth - 1 - clampedIdx);
  const depthOffset = srcDepthCoord * strides[depthSpec.axis];
  const hStride = strides[horiz.axis];
  const vStride = strides[vertUp.axis];
  const d = vol.data;
  const out = new Float32Array(width * height);

  for (let row = 0; row < height; row++) {
    // row=0 is top of display (+vertUp in world space)
    const srcV = vertUp.sign > 0 ? (height - 1 - row) : row;
    const rowBase = depthOffset + srcV * vStride;
    const dstRow = row * width;
    if (horiz.sign > 0) {
      for (let col = 0; col < width; col++) {
        out[dstRow + col] = d[rowBase + col * hStride];
      }
    } else {
      for (let col = 0; col < width; col++) {
        out[dstRow + col] = d[rowBase + (width - 1 - col) * hStride];
      }
    }
  }

  return {
    width,
    height,
    depth,
    index: clampedIdx,
    spacingX: vol.spacing[horiz.axis],
    spacingY: vol.spacing[vertUp.axis],
    sliceAxis: depthSpec.axis,
    sliceSign: depthSpec.sign,
    labels,
    data: out,
  };
}

/** Extract an axis-aligned orthogonal slice (axial=z, coronal=y, sagittal=x). */
export function extractOrthoSlice(vol, plane, index) {
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const d = vol.data;
  if (plane === 'axial') {
    const k = Math.max(0, Math.min(nz - 1, Math.round(index)));
    const out = new Float32Array(nx * ny);
    const base = k * xy;
    for (let j = 0; j < ny; j++) {
      // Flip j vertically so anterior (higher y) is at top of display
      const srcRow = (ny - 1 - j) * nx;
      const dstRow = j * nx;
      for (let i = 0; i < nx; i++) {
        out[dstRow + i] = d[base + srcRow + i];
      }
    }
    return { width: nx, height: ny, depth: nz, index: k, spacingX: vol.spacing[0], spacingY: vol.spacing[1], data: out };
  }
  if (plane === 'coronal') {
    const j = Math.max(0, Math.min(ny - 1, Math.round(index)));
    const out = new Float32Array(nx * nz);
    for (let k = 0; k < nz; k++) {
      // Superior (higher z) at top
      const srcZ = (nz - 1 - k) * xy + j * nx;
      const dstRow = k * nx;
      for (let i = 0; i < nx; i++) {
        out[dstRow + i] = d[srcZ + i];
      }
    }
    return { width: nx, height: nz, depth: ny, index: j, spacingX: vol.spacing[0], spacingY: vol.spacing[2], data: out };
  }
  // sagittal
  const i = Math.max(0, Math.min(nx - 1, Math.round(index)));
  const out = new Float32Array(ny * nz);
  for (let k = 0; k < nz; k++) {
    const srcZ = (nz - 1 - k) * xy;
    const dstRow = k * ny;
    for (let j = 0; j < ny; j++) {
      out[dstRow + j] = d[srcZ + j * nx + i];
    }
  }
  return { width: ny, height: nz, depth: nx, index: i, spacingX: vol.spacing[1], spacingY: vol.spacing[2], data: out };
}

/**
 * Extract an oblique 2D slice (or thick slab: mean/mip/raysum) in patient-space mm.
 * Center of the output image sits at `centerMm`.
 * `uAxisMm` points left->right (+col), `vAxisMm` points top->bottom (+row),
 * `nAxisMm` is the slab normal (cross(u, v) if omitted).
 */
export function extractObliqueSlice(vol, {
  centerMm,
  uAxisMm,
  vAxisMm,
  nAxisMm = null,
  widthPx,
  heightPx,
  stepMm = 0.5,
  slabThicknessMm = 0,
  slabMode = 'mean',
  fillValue = -1000,
}) {
  const u = norm3(uAxisMm);
  const v = norm3(vAxisMm);
  const n = nAxisMm ? norm3(nAxisMm) : norm3(cross3(u, v));
  const halfW = (widthPx - 1) * 0.5;
  const halfH = (heightPx - 1) * 0.5;
  const out = new Float32Array(widthPx * heightPx);

  const slabSteps = slabThicknessMm > stepMm * 0.5
    ? Math.max(1, Math.round(slabThicknessMm / stepMm))
    : 1;
  const halfSlab = (slabSteps - 1) * 0.5;

  for (let row = 0; row < heightPx; row++) {
    const dv = (row - halfH) * stepMm;
    for (let col = 0; col < widthPx; col++) {
      const du = (col - halfW) * stepMm;
      const bx = centerMm[0] + u[0] * du + v[0] * dv;
      const by = centerMm[1] + u[1] * du + v[1] * dv;
      const bz = centerMm[2] + u[2] * du + v[2] * dv;

      if (slabSteps === 1) {
        out[row * widthPx + col] = sampleVolumeWorld(vol, bx, by, bz, fillValue);
      } else if (slabMode === 'mip') {
        let best = -Infinity;
        for (let s = 0; s < slabSteps; s++) {
          const dn = (s - halfSlab) * stepMm;
          const val = sampleVolumeWorld(vol, bx + n[0] * dn, by + n[1] * dn, bz + n[2] * dn, fillValue);
          if (val > best) best = val;
        }
        out[row * widthPx + col] = best;
      } else {
        let sum = 0;
        for (let s = 0; s < slabSteps; s++) {
          const dn = (s - halfSlab) * stepMm;
          const val = sampleVolumeWorld(vol, bx + n[0] * dn, by + n[1] * dn, bz + n[2] * dn, fillValue);
          sum += slabMode === 'raysum' ? Math.max(0, val - fillValue) : val;
        }
        out[row * widthPx + col] = slabMode === 'raysum' ? sum * stepMm : sum / slabSteps;
      }
    }
  }
  return { width: widthPx, height: heightPx, stepMm, centerMm, uAxisMm: u, vAxisMm: v, nAxisMm: n, data: out };
}

/**
 * Sample a 2D/3D Catmull-Rom polyline at uniform arc-length intervals (mm).
 * Returns array of { point: [x,y,z], tangent: [x,y,z], normal: [x,y,z], arcMm }.
 */
export function resampleArchSpline3d(controlPointsMm, stepMm = 0.5, { maxLengthMm = 600, maxSamples = 2000 } = {}) {
  if (!Array.isArray(controlPointsMm) || controlPointsMm.length < 2) {
    throw new Error('At least 2 control points are required for arch spline resampling.');
  }
  // Dense uniform-parameter Catmull-Rom evaluation, then arc-length resampling
  const dense = [];
  const pts = controlPointsMm;
  const n = pts.length;
  const subSteps = 24;
  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(n - 1, i + 2)];
    const startT = i === 0 ? 0 : 1;
    for (let s = startT; s <= subSteps; s++) {
      const t = s / subSteps;
      const t2 = t * t;
      const t3 = t2 * t;
      const pt = [0, 0, 0];
      for (let axis = 0; axis < 3; axis++) {
        pt[axis] = 0.5 * (
          2 * p1[axis]
          + (-p0[axis] + p2[axis]) * t
          + (2 * p0[axis] - 5 * p1[axis] + 4 * p2[axis] - p3[axis]) * t2
          + (-p0[axis] + 3 * p1[axis] - 3 * p2[axis] + p3[axis]) * t3
        );
      }
      dense.push(pt);
    }
  }
  const cumLen = [0];
  for (let i = 1; i < dense.length; i++) {
    cumLen.push(cumLen[i - 1] + dist3(dense[i - 1], dense[i]));
  }
  const totalLen = cumLen[cumLen.length - 1];
  if (totalLen < 1e-6) {
    throw new Error('Arch control points are collapsed to zero length.');
  }
  if (totalLen > maxLengthMm) {
    throw new Error(`Arch length (${totalLen.toFixed(1)} mm) exceeds the ${maxLengthMm} mm safety limit.`);
  }
  const count = Math.max(2, Math.round(totalLen / Math.max(0.1, stepMm)) + 1);
  if (count > maxSamples) {
    throw new Error(`Arch sample count (${count}) exceeds the ${maxSamples} sample safety limit.`);
  }
  const samples = [];
  let cursor = 0;
  for (let k = 0; k < count; k++) {
    const target = (k / (count - 1)) * totalLen;
    while (cursor < cumLen.length - 2 && cumLen[cursor + 1] < target) {
      cursor++;
    }
    const segLen = Math.max(1e-9, cumLen[cursor + 1] - cumLen[cursor]);
    const frac = Math.max(0, Math.min(1, (target - cumLen[cursor]) / segLen));
    const a = dense[cursor];
    const b = dense[cursor + 1];
    samples.push({
      point: [
        a[0] + (b[0] - a[0]) * frac,
        a[1] + (b[1] - a[1]) * frac,
        a[2] + (b[2] - a[2]) * frac,
      ],
      arcMm: target,
    });
  }
  // Compute XY centroid of the arch so horizontal normals point consistently outward (buccal)
  // regardless of clockwise vs counter-clockwise control-point ordering.
  let cx = 0;
  let cy = 0;
  for (let k = 0; k < samples.length; k++) {
    cx += samples[k].point[0];
    cy += samples[k].point[1];
  }
  cx /= samples.length;
  cy /= samples.length;

  let outwardScore = 0;
  const rawNormals = [];
  for (let k = 0; k < samples.length; k++) {
    const prev = samples[Math.max(0, k - 1)].point;
    const next = samples[Math.min(samples.length - 1, k + 1)].point;
    const tangent = norm3(sub3(next, prev));
    const baseNormal = norm3([tangent[1], -tangent[0], 0]);
    const normal = baseNormal[0] === 0 && baseNormal[1] === 0 ? [0, 1, 0] : baseNormal;
    samples[k].tangent = tangent;
    rawNormals.push(normal);
    const rx = samples[k].point[0] - cx;
    const ry = samples[k].point[1] - cy;
    outwardScore += normal[0] * rx + normal[1] * ry;
  }
  const sign = outwardScore < -1e-6 ? -1 : 1;
  for (let k = 0; k < samples.length; k++) {
    samples[k].normal = [rawNormals[k][0] * sign, rawNormals[k][1] * sign, 0];
  }
  return { samples, totalLengthMm: totalLen };
}

/**
 * Reconstruct a curved panoramic MPR along an axial arch spline (controlPointsMm).
 */
export function buildCurvedMpr(vol, controlPointsMm, {
  zMinMm = null,
  zMaxMm = null,
  stepMm = 0.5,
  slabThicknessMm = 8.0,
  slabMode = 'raysum',
  fillValue = -1000,
  signal = null,
} = {}) {
  checkAbort(signal);
  const { samples, totalLengthMm } = resampleArchSpline3d(controlPointsMm, stepMm);
  // Compute world Z bounds across ALL 8 volume corners (required for oblique/tilted affines)
  let volZMin = Infinity;
  let volZMax = -Infinity;
  const xs = [0, vol.dims[0] - 1];
  const ys = [0, vol.dims[1] - 1];
  const zs = [0, vol.dims[2] - 1];
  for (const ci of xs) {
    for (const cj of ys) {
      for (const ck of zs) {
        const zCorner = voxelToWorld(vol.affine, ci, cj, ck)[2];
        if (zCorner < volZMin) volZMin = zCorner;
        if (zCorner > volZMax) volZMax = zCorner;
      }
    }
  }
  const zLo = zMinMm !== null ? Math.max(volZMin, zMinMm) : volZMin;
  const zHi = zMaxMm !== null ? Math.min(volZMax, zMaxMm) : volZMax;
  const heightPx = Math.max(2, Math.round((zHi - zLo) / stepMm) + 1);
  const widthPx = samples.length;

  const slabSteps = slabThicknessMm > stepMm * 0.5
    ? Math.max(1, Math.round(slabThicknessMm / stepMm))
    : 1;
  const halfSlab = (slabSteps - 1) * 0.5;
  const data = new Float32Array(widthPx * heightPx);

  for (let row = 0; row < heightPx; row++) {
    if ((row & 15) === 0) checkAbort(signal);
    const z = zHi - row * stepMm; // Superior at top
    for (let col = 0; col < widthPx; col++) {
      const s = samples[col];
      const px = s.point[0];
      const py = s.point[1];
      const nx = s.normal[0];
      const ny = s.normal[1];
      if (slabSteps === 1) {
        data[row * widthPx + col] = sampleVolumeWorld(vol, px, py, z, fillValue);
      } else if (slabMode === 'mip') {
        let best = -Infinity;
        for (let k = 0; k < slabSteps; k++) {
          const dn = (k - halfSlab) * stepMm;
          const v = sampleVolumeWorld(vol, px + nx * dn, py + ny * dn, z, fillValue);
          if (v > best) best = v;
        }
        data[row * widthPx + col] = best;
      } else {
        let sum = 0;
        for (let k = 0; k < slabSteps; k++) {
          const dn = (k - halfSlab) * stepMm;
          const v = sampleVolumeWorld(vol, px + nx * dn, py + ny * dn, z, fillValue);
          sum += slabMode === 'raysum' ? Math.max(0, v - fillValue) : v;
        }
        data[row * widthPx + col] = slabMode === 'raysum' ? sum * stepMm : sum / slabSteps;
      }
    }
  }
  return {
    width: widthPx,
    height: heightPx,
    stepMm,
    zMinMm: zLo,
    zMaxMm: zHi,
    totalLengthMm,
    samples,
    data,
  };
}

/** Binary min-heap for fast 3D Dijkstra minimal-path tracing. */
class MinHeap {
  constructor() {
    this.keys = [];
    this.vals = [];
  }
  get size() {
    return this.keys.length;
  }
  push(key, val) {
    const keys = this.keys;
    const vals = this.vals;
    let i = keys.length;
    keys.push(key);
    vals.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      keys[i] = keys[p];
      vals[i] = vals[p];
      i = p;
    }
    keys[i] = key;
    vals[i] = val;
  }
  pop() {
    const keys = this.keys;
    const vals = this.vals;
    const topKey = keys[0];
    const topVal = vals[0];
    const lastKey = keys.pop();
    const lastVal = vals.pop();
    if (keys.length > 0) {
      let i = 0;
      const n = keys.length;
      for (;;) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && keys[l] < (smallest === i ? lastKey : keys[smallest])) smallest = l;
        if (r < n && keys[r] < (smallest === i ? lastKey : keys[smallest])) smallest = r;
        if (smallest === i) break;
        keys[i] = keys[smallest];
        vals[i] = vals[smallest];
        i = smallest;
      }
      keys[i] = lastKey;
      vals[i] = lastVal;
    }
    return { key: topKey, val: topVal };
  }
}

/**
 * Bounded 3D minimal-path centerline tracer between two voxel seeds (or waypoints),
 * preferring dark-lumen tubular voxels (e.g., mandibular canal inside trabecular/cortical bone).
 */
export function traceTubularCenterline(vol, startVox, endVox, {
  targetIntensity = -200,
  intensitySigma = 350,
  marginMm = null,
  marginVoxels = null,
  maxExpanded = null,
  signal = null,
} = {}) {
  checkAbort(signal);
  const [nx, ny, nz] = vol.dims;
  const [sx, sy, sz] = vol.spacing;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));
  const s = [clamp(startVox[0], 0, nx - 1), clamp(startVox[1], 0, ny - 1), clamp(startVox[2], 0, nz - 1)];
  const e = [clamp(endVox[0], 0, nx - 1), clamp(endVox[1], 0, ny - 1), clamp(endVox[2], 0, nz - 1)];

  // Default to a physical 12 mm search margin so high-resolution CBCT volumes (e.g. 0.15 mm)
  // are never cropped to a few millimetres around the chord. If the ROI exceeds the 12M voxel
  // budget on ultra-high-resolution scans, adaptively shrink the margin down to >= 6 mm.
  const MAX_ROI_VOXELS = 12_000_000;
  const useMm = marginMm !== null ? marginMm : (marginVoxels === null ? 12.0 : null);
  const computeBox = (curMm) => {
    const mx = curMm !== null ? Math.max(2, Math.ceil(curMm / Math.max(0.05, sx))) : Math.max(1, Math.round(marginVoxels));
    const my = curMm !== null ? Math.max(2, Math.ceil(curMm / Math.max(0.05, sy))) : Math.max(1, Math.round(marginVoxels));
    const mz = curMm !== null ? Math.max(2, Math.ceil(curMm / Math.max(0.05, sz))) : Math.max(1, Math.round(marginVoxels));
    const lx0 = Math.max(0, Math.min(s[0], e[0]) - mx);
    const lx1 = Math.min(nx - 1, Math.max(s[0], e[0]) + mx);
    const ly0 = Math.max(0, Math.min(s[1], e[1]) - my);
    const ly1 = Math.min(ny - 1, Math.max(s[1], e[1]) + my);
    const lz0 = Math.max(0, Math.min(s[2], e[2]) - mz);
    const lz1 = Math.min(nz - 1, Math.max(s[2], e[2]) + mz);
    const lbx = lx1 - lx0 + 1;
    const lby = ly1 - ly0 + 1;
    const lbz = lz1 - lz0 + 1;
    return { x0: lx0, x1: lx1, y0: ly0, y1: ly1, z0: lz0, z1: lz1, bx: lbx, by: lby, bz: lbz, bSize: lbx * lby * lbz };
  };

  let curMarginMm = useMm;
  let box = computeBox(curMarginMm);
  if (useMm !== null && box.bSize > MAX_ROI_VOXELS) {
    let lo = 6.0;
    let hi = useMm;
    const minBox = computeBox(lo);
    box = minBox;
    if (minBox.bSize <= MAX_ROI_VOXELS) {
      for (let iter = 0; iter < 12; iter++) {
        const mid = (lo + hi) * 0.5;
        const cand = computeBox(mid);
        if (cand.bSize <= MAX_ROI_VOXELS) {
          lo = mid;
          box = cand;
        } else {
          hi = mid;
        }
      }
      curMarginMm = lo;
    }
  }
  const { x0, x1, y0, y1, z0, z1, bx, by, bz, bSize } = box;
  if (bSize > MAX_ROI_VOXELS) {
    throw new Error(
      `Mandibular canal search ROI (${bSize.toLocaleString()} voxels) exceeds the ${MAX_ROI_VOXELS.toLocaleString()}-voxel budget. Place closer seeds or downsample ultra-high-resolution CBCT volumes before tracing.`,
    );
  }

  // Scale default expansion budget with voxel density (0.125 mm^3 = 0.5 mm isotropic reference)
  // so high-resolution 0.2-0.25 mm CBCT scans do not exhaust a fixed 400k-voxel budget.
  const voxelVolMm3 = Math.max(1e-4, sx * sy * sz);
  const densityScale = Math.max(1, 0.125 / voxelVolMm3);
  const effectiveMaxExpanded = Number.isFinite(maxExpanded)
    ? Math.max(0, Math.floor(maxExpanded))
    : Math.min(bSize, Math.min(4_000_000, Math.round(400_000 * densityScale)));

  const xy = nx * ny;
  const vData = vol.data;

  // Coarse (~1 mm) min-pooled reachability pre-check on large ROIs when using the default budget:
  // if every path between start and end must tunnel through more than 6 mm of solid cortical bone
  // (voxels > targetIntensity + 650), abort early instead of spending millions of A* expansions.
  if (!Number.isFinite(maxExpanded) && bSize > 400_000 && !(s[0] === e[0] && s[1] === e[1] && s[2] === e[2])) {
    const strideX = Math.max(1, Math.round(1.0 / Math.max(0.05, sx)));
    const strideY = Math.max(1, Math.round(1.0 / Math.max(0.05, sy)));
    const strideZ = Math.max(1, Math.round(1.0 / Math.max(0.05, sz)));
    const gx = Math.ceil(bx / strideX);
    const gy = Math.ceil(by / strideY);
    const gz = Math.ceil(bz / strideZ);
    const gSize = gx * gy * gz;
    const boneCutoff = targetIntensity + 650;
    const blockFree = new Uint8Array(gSize);

    for (let kz = 0; kz < bz; kz++) {
      if ((kz & 15) === 0) checkAbort(signal);
      const gk = Math.floor(kz / strideZ) * gx * gy;
      const vzOff = (z0 + kz) * xy;
      for (let ky = 0; ky < by; ky++) {
        const gj = gk + Math.floor(ky / strideY) * gx;
        const vyOff = vzOff + (y0 + ky) * nx + x0;
        for (let kx = 0; kx < bx; kx++) {
          if (vData[vyOff + kx] <= boneCutoff) {
            blockFree[gj + Math.floor(kx / strideX)] = 1;
          }
        }
      }
    }

    const gStart = Math.floor((s[0] - x0) / strideX)
      + Math.floor((s[1] - y0) / strideY) * gx
      + Math.floor((s[2] - z0) / strideZ) * gx * gy;
    const gEnd = Math.floor((e[0] - x0) / strideX)
      + Math.floor((e[1] - y0) / strideY) * gx
      + Math.floor((e[2] - z0) / strideZ) * gx * gy;

    const MAX_CORTICAL_BLOCKS = 6;
    const gDist = new Uint8Array(gSize);
    gDist.fill(255);
    const buckets = Array.from({ length: MAX_CORTICAL_BLOCKS + 1 }, () => []);
    const startCost = blockFree[gStart] ? 0 : 1;
    if (startCost <= MAX_CORTICAL_BLOCKS) {
      gDist[gStart] = startCost;
      buckets[startCost].push(gStart);
    }
    let coarseReachable = gStart === gEnd;
    for (let cost = 0; cost <= MAX_CORTICAL_BLOCKS && !coarseReachable; cost++) {
      const q = buckets[cost];
      for (let qi = 0; qi < q.length; qi++) {
        const cur = q[qi];
        if (gDist[cur] < cost) continue;
        if (cur === gEnd) {
          coarseReachable = true;
          break;
        }
        const czG = Math.floor(cur / (gx * gy));
        const remG = cur - czG * gx * gy;
        const cyG = Math.floor(remG / gx);
        const cxG = remG - cyG * gx;
        for (let dz = -1; dz <= 1; dz++) {
          const uz = czG + dz;
          if (uz < 0 || uz >= gz) continue;
          for (let dy = -1; dy <= 1; dy++) {
            const uy = cyG + dy;
            if (uy < 0 || uy >= gy) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const ux = cxG + dx;
              if (ux < 0 || ux >= gx) continue;
              const nid = ux + uy * gx + uz * gx * gy;
              const nc = cost + (blockFree[nid] ? 0 : 1);
              if (nc <= MAX_CORTICAL_BLOCKS && nc < gDist[nid]) {
                gDist[nid] = nc;
                buckets[nc].push(nid);
              }
            }
          }
        }
      }
    }

    if (!coarseReachable) {
      return {
        pointsMm: [voxelToWorld(vol.affine, s[0], s[1], s[2]), voxelToWorld(vol.affine, e[0], e[1], e[2])],
        expandedVoxels: 0,
        maxExpanded: effectiveMaxExpanded,
        reachedTarget: false,
      };
    }
  }

  const bIdx = (x, y, z) => (x - x0) + (y - y0) * bx + (z - z0) * bx * by;
  const distArr = new Float32Array(bSize);
  distArr.fill(Infinity);
  const prevArr = new Int32Array(bSize);
  prevArr.fill(-1);
  const visited = new Uint8Array(bSize);

  const startId = bIdx(s[0], s[1], s[2]);
  const endId = bIdx(e[0], e[1], e[2]);
  distArr[startId] = 0;

  const heap = new MinHeap();
  const startH = Math.hypot((s[0] - e[0]) * sx, (s[1] - e[1]) * sy, (s[2] - e[2]) * sz);
  heap.push(startH, startId);

  const neighbors = [];
  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        neighbors.push([dx, dy, dz, Math.hypot(dx * sx, dy * sy, dz * sz)]);
      }
    }
  }

  const invSigma = 1 / Math.max(25, intensitySigma);
  const ex = e[0];
  const ey = e[1];
  const ez = e[2];
  let expanded = 0;
  let reachedTarget = startId === endId;

  while (heap.size > 0) {
    if ((expanded & 4095) === 0) checkAbort(signal);
    if (expanded >= effectiveMaxExpanded) break;
    const { val: cur } = heap.pop();
    if (visited[cur]) continue;
    visited[cur] = 1;
    expanded++;
    if (cur === endId) {
      reachedTarget = true;
      break;
    }
    const curDist = distArr[cur];

    const czLocal = Math.floor(cur / (bx * by));
    const rem = cur - czLocal * bx * by;
    const cyLocal = Math.floor(rem / bx);
    const cxLocal = rem - cyLocal * bx;
    const cx = cxLocal + x0;
    const cy = cyLocal + y0;
    const cz = czLocal + z0;

    for (let n = 0; n < neighbors.length; n++) {
      const [dx, dy, dz, stepMm] = neighbors[n];
      const ux = cx + dx;
      const uy = cy + dy;
      const uz = cz + dz;
      if (ux < x0 || ux > x1 || uy < y0 || uy > y1 || uz < z0 || uz > z1) continue;
      const nid = bIdx(ux, uy, uz);
      if (visited[nid]) continue;
      const intensity = vData[ux + uy * nx + uz * xy];
      const delta = (intensity - targetIntensity) * invSigma;
      // Dark lumen (near targetIntensity) has cost ~1.0; bright cortical bone has high penalty.
      // Because penalty >= 1 everywhere, Euclidean distance to target is an admissible, consistent A* heuristic.
      const penalty = 1 + 12 * delta * delta + (intensity > targetIntensity + 650 ? 40 : 0);
      const cand = curDist + stepMm * penalty;
      if (cand < distArr[nid]) {
        distArr[nid] = cand;
        prevArr[nid] = cur;
        const h = Math.hypot((ux - ex) * sx, (uy - ey) * sy, (uz - ez) * sz);
        heap.push(cand + h, nid);
      }
    }
  }

  const rawVox = [];
  if (reachedTarget) {
    let cur = endId;
    while (cur !== -1) {
      const czLocal = Math.floor(cur / (bx * by));
      const rem = cur - czLocal * bx * by;
      const cyLocal = Math.floor(rem / bx);
      const cxLocal = rem - cyLocal * bx;
      rawVox.push([cxLocal + x0, cyLocal + y0, czLocal + z0]);
      if (cur === startId) break;
      cur = prevArr[cur];
    }
    rawVox.reverse();
  } else {
    rawVox.push(s, e);
  }

  // Convert to world mm and light Gaussian smoothing keeping endpoints fixed
  const ptsMm = rawVox.map(([i, j, k]) => voxelToWorld(vol.affine, i, j, k));
  const smoothed = ptsMm.map((p) => [...p]);
  for (let iter = 0; iter < 3; iter++) {
    for (let i = 1; i < smoothed.length - 1; i++) {
      for (let a = 0; a < 3; a++) {
        smoothed[i][a] = 0.25 * ptsMm[i - 1][a] + 0.5 * ptsMm[i][a] + 0.25 * ptsMm[i + 1][a];
      }
    }
    for (let i = 1; i < smoothed.length - 1; i++) {
      ptsMm[i] = [...smoothed[i]];
    }
  }
  return { pointsMm: smoothed, expandedVoxels: expanded, maxExpanded: effectiveMaxExpanded, reachedTarget };
}

/**
 * Bounded 6-connected 3D region growing with 6-face exterior leak detection
 * and optional patient-space world-Z bounds (for oblique/rotated CBCT volumes).
 */
export function regionGrow3d(vol, seedVox, {
  minVal = -1000,
  maxVal = -300,
  boundsVox = null,
  worldZBounds = null,
  maxVoxels = 2_000_000,
  signal = null,
} = {}) {
  checkAbort(signal);
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const x0 = Math.max(0, Math.floor(boundsVox?.x0 ?? 0));
  const x1 = Math.min(nx - 1, Math.floor(boundsVox?.x1 ?? nx - 1));
  const y0 = Math.max(0, Math.floor(boundsVox?.y0 ?? 0));
  const y1 = Math.min(ny - 1, Math.floor(boundsVox?.y1 ?? ny - 1));
  const z0 = Math.max(0, Math.floor(boundsVox?.z0 ?? 0));
  const z1 = Math.min(nz - 1, Math.floor(boundsVox?.z1 ?? nz - 1));

  const sx = Math.max(x0, Math.min(x1, Math.round(seedVox[0])));
  const sy = Math.max(y0, Math.min(y1, Math.round(seedVox[1])));
  const sz = Math.max(z0, Math.min(z1, Math.round(seedVox[2])));

  const hasWorldZ = Array.isArray(worldZBounds)
    && worldZBounds.length === 2
    && Number.isFinite(worldZBounds[0])
    && Number.isFinite(worldZBounds[1]);
  const wzLo = hasWorldZ ? Math.min(worldZBounds[0], worldZBounds[1]) : -Infinity;
  const wzHi = hasWorldZ ? Math.max(worldZBounds[0], worldZBounds[1]) : Infinity;
  const a8 = vol.affine[8];
  const a9 = vol.affine[9];
  const a10 = vol.affine[10];
  const a11 = vol.affine[11];

  const mask = new Uint8Array(nx * ny * nz);
  const seedIdx = sx + sy * nx + sz * xy;
  const seedIntensity = vol.data[seedIdx];
  const seedWz = a8 * sx + a9 * sy + a10 * sz + a11;
  if (
    seedIntensity < minVal
    || seedIntensity > maxVal
    || (hasWorldZ && (seedWz < wzLo - 1e-6 || seedWz > wzHi + 1e-6))
  ) {
    return {
      mask,
      voxelCount: 0,
      volumeMm3: 0,
      touchedBoundary: false,
      truncatedByBudget: false,
      seedIntensity,
    };
  }

  const queue = new Int32Array(Math.min(nx * ny * nz, maxVoxels + 1));
  let head = 0;
  let tail = 0;
  mask[seedIdx] = 1;
  queue[tail++] = seedIdx;
  let count = 1;
  let touchedBoundary = false;
  let truncatedByBudget = false;

  const data = vol.data;
  while (head < tail) {
    if ((head & 8191) === 0) checkAbort(signal);
    const idx = queue[head++];
    const k = Math.floor(idx / xy);
    const rem = idx - k * xy;
    const j = Math.floor(rem / nx);
    const i = rem - j * nx;

    if (i === 0 || i === nx - 1 || j === 0 || j === ny - 1 || k === 0 || k === nz - 1) {
      touchedBoundary = true;
    }

    const tryPush = (ni, nj, nk) => {
      if (ni < x0 || ni > x1 || nj < y0 || nj > y1 || nk < z0 || nk > z1) return;
      const nIdx = ni + nj * nx + nk * xy;
      if (mask[nIdx]) return;
      if (hasWorldZ) {
        const wz = a8 * ni + a9 * nj + a10 * nk + a11;
        if (wz < wzLo - 1e-6 || wz > wzHi + 1e-6) return;
      }
      const v = data[nIdx];
      if (v < minVal || v > maxVal) return;
      if (count >= maxVoxels) {
        truncatedByBudget = true;
        return;
      }
      mask[nIdx] = 1;
      queue[tail++] = nIdx;
      count++;
    };

    tryPush(i - 1, j, k);
    tryPush(i + 1, j, k);
    tryPush(i, j - 1, k);
    tryPush(i, j + 1, k);
    tryPush(i, j, k - 1);
    tryPush(i, j, k + 1);
  }

  return {
    mask,
    voxelCount: count,
    volumeMm3: count * vol.voxelVolumeMm3,
    touchedBoundary,
    truncatedByBudget,
    seedIntensity,
  };
}

/**
 * Encode triangle list (array of [[x0,y0,z0],[x1,y1,z1],[x2,y2,z2]]) to a Binary STL Uint8Array.
 */
export function encodeBinaryStl(triangles, headerText = 'Neurodesk Dental 3D STL') {
  if (triangles.length > MAX_STL_TRIANGLES) {
    throw new Error(`STL triangle count (${triangles.length}) exceeds limit (${MAX_STL_TRIANGLES}).`);
  }
  const buf = new ArrayBuffer(84 + triangles.length * 50);
  const out = new Uint8Array(buf);
  const dv = new DataView(buf);
  const hdr = String(headerText).slice(0, 79);
  for (let i = 0; i < hdr.length; i++) {
    out[i] = hdr.charCodeAt(i) & 0x7f;
  }
  dv.setUint32(80, triangles.length, true);
  let off = 84;
  for (let t = 0; t < triangles.length; t++) {
    const [a, b, c] = triangles[t];
    const n = norm3(cross3(sub3(b, a), sub3(c, a)));
    dv.setFloat32(off, n[0], true);
    dv.setFloat32(off + 4, n[1], true);
    dv.setFloat32(off + 8, n[2], true);
    dv.setFloat32(off + 12, a[0], true);
    dv.setFloat32(off + 16, a[1], true);
    dv.setFloat32(off + 20, a[2], true);
    dv.setFloat32(off + 24, b[0], true);
    dv.setFloat32(off + 28, b[1], true);
    dv.setFloat32(off + 32, b[2], true);
    dv.setFloat32(off + 36, c[0], true);
    dv.setFloat32(off + 40, c[1], true);
    dv.setFloat32(off + 44, c[2], true);
    dv.setUint16(off + 48, 0, true);
    off += 50;
  }
  return out;
}

/**
 * Extract a closed, outward-oriented voxel-boundary Binary STL from a binary mask in patient-space mm.
 * Guarantees watertightness (every exposed voxel face emits 2 consistently wound triangles).
 */
export function maskToBinaryStl(mask, vol, { headerText = 'Neurodesk Dental Mask STL', signal = null } = {}) {
  checkAbort(signal);
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  // Determine handedness of affine so outward winding matches det(affine) sign
  const det = vol.affine[0] * (vol.affine[5] * vol.affine[10] - vol.affine[6] * vol.affine[9])
    - vol.affine[1] * (vol.affine[4] * vol.affine[10] - vol.affine[6] * vol.affine[8])
    + vol.affine[2] * (vol.affine[4] * vol.affine[9] - vol.affine[5] * vol.affine[8]);
  const flipWinding = det < 0;

  const triangles = [];
  const pushQuad = (c0, c1, c2, c3) => {
    const p0 = voxelToWorld(vol.affine, c0[0], c0[1], c0[2]);
    const p1 = voxelToWorld(vol.affine, c1[0], c1[1], c1[2]);
    const p2 = voxelToWorld(vol.affine, c2[0], c2[1], c2[2]);
    const p3 = voxelToWorld(vol.affine, c3[0], c3[1], c3[2]);
    if (flipWinding) {
      triangles.push([p0, p2, p1], [p0, p3, p2]);
    } else {
      triangles.push([p0, p1, p2], [p0, p2, p3]);
    }
  };

  for (let k = 0; k < nz; k++) {
    if ((k & 3) === 0) checkAbort(signal);
    for (let j = 0; j < ny; j++) {
      const rowBase = k * xy + j * nx;
      for (let i = 0; i < nx; i++) {
        if (!mask[rowBase + i]) continue;
        const x0 = i - 0.5;
        const x1 = i + 0.5;
        const y0 = j - 0.5;
        const y1 = j + 0.5;
        const z0 = k - 0.5;
        const z1 = k + 0.5;
        // +X face
        if (i === nx - 1 || !mask[rowBase + i + 1]) {
          pushQuad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]);
        }
        // -X face
        if (i === 0 || !mask[rowBase + i - 1]) {
          pushQuad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]);
        }
        // +Y face
        if (j === ny - 1 || !mask[rowBase + nx + i]) {
          pushQuad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]);
        }
        // -Y face
        if (j === 0 || !mask[rowBase - nx + i]) {
          pushQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
        }
        // +Z face
        if (k === nz - 1 || !mask[rowBase + xy + i]) {
          pushQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
        }
        // -Z face
        if (k === 0 || !mask[rowBase - xy + i]) {
          pushQuad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]);
        }
        if (triangles.length > MAX_STL_TRIANGLES) {
          throw new Error(`Mask STL exceeded ${MAX_STL_TRIANGLES} triangle safety limit.`);
        }
      }
    }
  }
  return { stlBytes: encodeBinaryStl(triangles, headerText), triangleCount: triangles.length };
}

/**
 * Generate a closed, capped tubular Binary STL mesh along a 3D centerline in patient-space mm.
 * Useful for mandibular canal exports and cylindrical/tapered virtual implants.
 */
export function tubeToBinaryStl(pointsMm, radiiMm, { radialSegments = 16, headerText = 'Neurodesk Dental Tube STL (RAS mm)' } = {}) {
  if (!Array.isArray(pointsMm) || pointsMm.length < 2) {
    throw new Error('At least 2 centerline points are required to build a tube STL.');
  }
  const n = pointsMm.length;
  const segs = Math.max(6, Math.round(radialSegments));
  const expectedTriangles = (n - 1) * segs * 2 + segs * 2;
  if (expectedTriangles > MAX_STL_TRIANGLES) {
    throw new Error(`Tube STL triangle count (${expectedTriangles}) exceeds limit (${MAX_STL_TRIANGLES}).`);
  }
  const rings = [];

  let prevU = null;
  for (let i = 0; i < n; i++) {
    const pPrev = pointsMm[Math.max(0, i - 1)];
    const pNext = pointsMm[Math.min(n - 1, i + 1)];
    const t = norm3(sub3(pNext, pPrev));
    let u;
    if (!prevU) {
      const ref = Math.abs(t[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      u = norm3(cross3(t, ref));
    } else {
      // Parallel transport to prevent twisting
      const proj = dot3(prevU, t);
      u = norm3(sub3(prevU, scale3(t, proj)));
      if (Math.hypot(u[0], u[1], u[2]) < 1e-6) {
        const ref = Math.abs(t[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
        u = norm3(cross3(t, ref));
      }
    }
    const v = norm3(cross3(t, u));
    prevU = u;
    const r = Math.max(0.1, Array.isArray(radiiMm) ? (radiiMm[i] ?? radiiMm[0]) : Number(radiiMm));
    const ring = [];
    for (let s = 0; s < segs; s++) {
      const ang = (2 * Math.PI * s) / segs;
      const ca = Math.cos(ang) * r;
      const sa = Math.sin(ang) * r;
      ring.push([
        pointsMm[i][0] + u[0] * ca + v[0] * sa,
        pointsMm[i][1] + u[1] * ca + v[1] * sa,
        pointsMm[i][2] + u[2] * ca + v[2] * sa,
      ]);
    }
    rings.push(ring);
  }

  const triangles = [];
  for (let i = 0; i < n - 1; i++) {
    const r0 = rings[i];
    const r1 = rings[i + 1];
    for (let s = 0; s < segs; s++) {
      const sNext = (s + 1) % segs;
      // Right-handed outward winding: (u, v, t) with v = cross(t, u), so (r1[sNext] - r0[s]) x (r1[s] - r0[s]) points outward (+radial)
      triangles.push([r0[s], r1[sNext], r1[s]]);
      triangles.push([r0[s], r0[sNext], r1[sNext]]);
    }
  }
  // End caps (outward facing)
  const firstCenter = pointsMm[0];
  const lastCenter = pointsMm[n - 1];
  for (let s = 0; s < segs; s++) {
    const sNext = (s + 1) % segs;
    triangles.push([firstCenter, rings[0][sNext], rings[0][s]]);
    triangles.push([lastCenter, rings[n - 1][s], rings[n - 1][sNext]]);
  }
  return { stlBytes: encodeBinaryStl(triangles, headerText), triangleCount: triangles.length };
}
