// NIfTI input and output validation for FireANTs (shared by browser app and Node CLI).
// Pure JS with no workspace dependencies.

const SCALAR_TYPES = Object.freeze({
  2: { method: 'getUint8', bytes: 1, bigint: false },
  4: { method: 'getInt16', bytes: 2, bigint: false },
  8: { method: 'getInt32', bytes: 4, bigint: false },
  16: { method: 'getFloat32', bytes: 4, bigint: false },
  64: { method: 'getFloat64', bytes: 8, bigint: false },
  256: { method: 'getInt8', bytes: 1, bigint: false },
  512: { method: 'getUint16', bytes: 2, bigint: false },
  768: { method: 'getUint32', bytes: 4, bigint: false },
  1024: { method: 'getBigInt64', bytes: 8, bigint: true },
  1280: { method: 'getBigUint64', bytes: 8, bigint: true },
});

const DATATYPE_NAMES = Object.freeze({
  32: 'complex64',
  128: 'RGB24',
  511: 'RGBA32',
  1792: 'complex128',
  2304: 'RGBA32',
});

function toUint8(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new Error('Expected NIfTI bytes.');
}

export async function inflateNifti(bufferLike) {
  const input = toUint8(bufferLike);
  if (input.byteLength < 2 || input[0] !== 0x1f || input[1] !== 0x8b) return input;
  const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function parseNiftiHeader(bytes, label) {
  if (bytes.byteLength < 348) throw new Error(`${label} is not a valid NIfTI image.`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let version = 0;
  let le = true;
  if (view.getInt32(0, true) === 348) {
    version = 1;
    le = true;
  } else if (view.getInt32(0, false) === 348) {
    version = 1;
    le = false;
  } else if (bytes.byteLength >= 540 && view.getInt32(0, true) === 540) {
    version = 2;
    le = true;
  } else if (bytes.byteLength >= 540 && view.getInt32(0, false) === 540) {
    version = 2;
    le = false;
  } else {
    throw new Error(`${label} is not a valid NIfTI image.`);
  }

  let dims;
  let datatype;
  let voxOffset;
  let sclSlope;
  let sclInter;
  if (version === 1) {
    const magic = String.fromCharCode(bytes[344], bytes[345], bytes[346], bytes[347]);
    if (magic !== 'n+1\0') throw new Error(`${label} is not a single-file NIfTI-1 image.`);
    dims = Array.from({ length: 8 }, (_, i) => view.getInt16(40 + i * 2, le));
    datatype = view.getInt16(70, le);
    voxOffset = view.getFloat32(108, le);
    sclSlope = view.getFloat32(112, le);
    sclInter = view.getFloat32(116, le);
  } else {
    const magic = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (magic !== 'n+2\0') throw new Error(`${label} is not a single-file NIfTI-2 image.`);
    datatype = view.getInt16(12, le);
    dims = Array.from({ length: 8 }, (_, i) => Number(view.getBigInt64(16 + i * 8, le)));
    voxOffset = Number(view.getBigInt64(168, le));
    sclSlope = view.getFloat64(176, le);
    sclInter = view.getFloat64(184, le);
  }
  return { version, le, view, dims, datatype, voxOffset, sclSlope, sclInter };
}

/**
 * Validate a NIfTI input before FireANTs runs: refuses 4D volumes, non-scalar datatypes (such as
 * RGB24 or complex), non-finite voxels (NaN/Infinity), and constant/all-zero volumes.
 */
export async function validateFireantsInput(bufferLike, label = 'The image') {
  const bytes = await inflateNifti(bufferLike);
  const { version, le, view, dims, datatype, voxOffset, sclSlope, sclInter } = parseNiftiHeader(bytes, label);
  const rank = Math.max(1, Math.min(7, dims[0]));
  let frames = 1;
  for (let d = 4; d <= rank; d += 1) frames *= Math.max(1, dims[d]);
  if (frames > 1) {
    throw new Error(`${label} has ${frames} volumes (4D). Extract a single 3D volume first.`);
  }
  if (rank < 3 || dims[1] < 2 || dims[2] < 2 || dims[3] < 2) {
    throw new Error(`${label} is not a 3D volume.`);
  }
  const type = SCALAR_TYPES[datatype];
  if (!type) {
    const typeName = DATATYPE_NAMES[datatype] ? ` (${DATATYPE_NAMES[datatype]})` : '';
    throw new Error(`${label} uses unsupported NIfTI datatype ${datatype}${typeName}. Choose a scalar 3D intensity image.`);
  }
  const minHeader = version === 2 ? 540 : 348;
  const offset = Math.ceil(voxOffset);
  const count = dims[1] * dims[2] * dims[3];
  if (!Number.isSafeInteger(offset) || offset < minHeader || offset + count * type.bytes > bytes.byteLength) {
    throw new Error(`${label} has truncated or invalid NIfTI voxel data.`);
  }
  const scaled = Number.isFinite(sclSlope) && sclSlope !== 0;
  const slope = scaled ? sclSlope : 1;
  const inter = scaled && Number.isFinite(sclInter) ? sclInter : 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < count; i += 1) {
    const raw = view[type.method](offset + i * type.bytes, le);
    const val = (type.bigint ? Number(raw) : raw) * slope + inter;
    if (!Number.isFinite(val)) {
      throw new Error(`${label} contains non-finite voxels (NaN or Infinity) and cannot be registered.`);
    }
    if (val < min) min = val;
    if (val > max) max = val;
  }
  if (!Number.isFinite(min) || min === max) {
    const valueText = Number.isFinite(min) ? ` (all voxels equal ${min})` : '';
    throw new Error(`${label} has no intensity variation${valueText} and cannot be registered.`);
  }
}

/**
 * Validate the resliced NIfTI output from FireANTs before opening it in the viewer or saving it.
 * Catches all-NaN or non-finite engine results with a clear message instead of a viewer crash.
 */
export async function validateFireantsOutput(bufferLike) {
  const bytes = await inflateNifti(bufferLike);
  const { version, le, view, dims, datatype, voxOffset, sclSlope, sclInter } = parseNiftiHeader(bytes, 'The registered output');
  const type = SCALAR_TYPES[datatype];
  if (!type) return;
  const minHeader = version === 2 ? 540 : 348;
  const offset = Math.ceil(voxOffset);
  const count = dims[1] * dims[2] * dims[3];
  if (!Number.isSafeInteger(offset) || offset < minHeader || offset + count * type.bytes > bytes.byteLength) return;
  const scaled = Number.isFinite(sclSlope) && sclSlope !== 0;
  const slope = scaled ? sclSlope : 1;
  const inter = scaled && Number.isFinite(sclInter) ? sclInter : 0;
  for (let i = 0; i < count; i += 1) {
    const raw = view[type.method](offset + i * type.bytes, le);
    const val = (type.bigint ? Number(raw) : raw) * slope + inter;
    if (!Number.isFinite(val)) {
      throw new Error('The FireANTs engine produced non-finite voxels (NaN or Infinity); check the input images and processing log.');
    }
  }
}

/**
 * Turn a generic cfireants exit error into a message that includes the engine's last diagnostic
 * line when available.
 */
export function describeFireantsFailure(error, logLines = []) {
  const base = error instanceof Error && error.message ? error.message : String(error || 'Unknown error');
  if (!/exited with status/i.test(base) || !logLines.length) return base;
  const detail = [...logLines]
    .reverse()
    .map((line) => String(line).trim())
    .find((line) => line && /error|failed|unsupported|invalid|cannot|abort|nan|exception/i.test(line));
  return detail ? `${detail} (${base})` : base;
}
