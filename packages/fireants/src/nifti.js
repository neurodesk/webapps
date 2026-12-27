// NIfTI input/output preparation and affine rotation checks for FireANTs (shared by app and CLI).
import { decodeNiftiBuffer, isGzipped } from '@neurodesk/webapp-components/file-io/nifti';
import { Matrix, SingularValueDecomposition, determinant } from 'ml-matrix';

// Inter-session upright neuroimaging head tilt is rarely above 25–30°; 35° allows normal
// positioning differences while flagging principal-axes flips and partial-FOV turns.
export const MAX_PLAUSIBLE_ROTATION_DEG = 35;

const SCALAR_TYPES = Object.freeze({
  2: { read: 'getUint8', write: 'setUint8', bytes: 1, bigint: false },
  4: { read: 'getInt16', write: 'setInt16', bytes: 2, bigint: false },
  8: { read: 'getInt32', write: 'setInt32', bytes: 4, bigint: false },
  16: { read: 'getFloat32', write: 'setFloat32', bytes: 4, bigint: false },
  64: { read: 'getFloat64', write: 'setFloat64', bytes: 8, bigint: false },
  256: { read: 'getInt8', write: 'setInt8', bytes: 1, bigint: false },
  512: { read: 'getUint16', write: 'setUint16', bytes: 2, bigint: false },
  768: { read: 'getUint32', write: 'setUint32', bytes: 4, bigint: false },
  1024: { read: 'getBigInt64', write: 'setBigInt64', bytes: 8, bigint: true },
  1280: { read: 'getBigUint64', write: 'setBigUint64', bytes: 8, bigint: true },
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

// Match the shared readNiftiVolumeAsync limit for a single 3D volume.
export async function inflateNifti(bufferLike, maxBytes = 512 * 1024 * 1024) {
  const input = toUint8(bufferLike);
  if (!isGzipped(input)) return input;
  const decoded = await decodeNiftiBuffer(input, { maxBytes: maxBytes + 1 });
  if (decoded.byteLength > maxBytes) {
    throw new Error(`Decompressed NIfTI exceeds ${maxBytes} bytes. Crop or downsample the image first.`);
  }
  return new Uint8Array(decoded);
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

const CFIREANTS_CONVERT_TYPES = Object.freeze({
  1024: 'int64',
  1280: 'uint64',
});

function formatFillValue(value) {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

/**
 * Validate and sanitize a NIfTI input before FireANTs runs: refuses 4D volumes, non-scalar
 * datatypes (such as RGB24 or complex), and images with no finite intensity variation.
 * Non-finite voxels (NaN/Infinity) are replaced with the finite minimum when below -500 (CT air)
 * or 0 otherwise, with a notice. int64/uint64 volumes are promoted to float32 before cfireants.
 */
export async function prepareFireantsInput(bufferLike, label = 'The image') {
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
  let finiteCount = 0;
  let nonFiniteCount = 0;
  for (let i = 0; i < count; i += 1) {
    const raw = view[type.read](offset + i * type.bytes, le);
    const val = (type.bigint ? Number(raw) : raw) * slope + inter;
    if (!Number.isFinite(val)) {
      nonFiniteCount += 1;
      continue;
    }
    finiteCount += 1;
    if (val < min) min = val;
    if (val > max) max = val;
  }
  const fillValue = Number.isFinite(min) && min < -500 ? min : 0;
  const hasVariation = finiteCount > 0 && (max > min || (nonFiniteCount > 0 && min !== fillValue));
  if (!hasVariation) {
    const valueText = finiteCount > 0 ? ` (all finite voxels equal ${min})` : ' (no finite voxels)';
    throw new Error(`${label} has no finite intensity variation${valueText} and cannot be registered.`);
  }
  const convertName = CFIREANTS_CONVERT_TYPES[datatype] ?? null;
  if (nonFiniteCount === 0 && !convertName) {
    return { bytes: toUint8(bufferLike), sanitized: false, nonFiniteCount: 0, notice: null };
  }

  let out;
  const noticeParts = [];
  if (convertName) {
    if (version === 1) {
      out = new Uint8Array(352 + count * 4);
      out.set(bytes.subarray(0, 348), 0);
      const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
      outView.setInt16(70, 16, le);
      outView.setInt16(72, 32, le);
      outView.setFloat32(108, 352, le);
      outView.setFloat32(112, 1, le);
      outView.setFloat32(116, 0, le);
      for (let i = 0; i < count; i += 1) {
        const raw = view[type.read](offset + i * type.bytes, le);
        const val = (type.bigint ? Number(raw) : raw) * slope + inter;
        outView.setFloat32(352 + i * 4, Number.isFinite(val) ? val : fillValue, le);
      }
    } else {
      out = new Uint8Array(544 + count * 4);
      out.set(bytes.subarray(0, 540), 0);
      const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
      outView.setInt16(12, 16, le);
      outView.setInt16(14, 32, le);
      outView.setBigInt64(168, 544n, le);
      outView.setFloat64(176, 1, le);
      outView.setFloat64(184, 0, le);
      for (let i = 0; i < count; i += 1) {
        const raw = view[type.read](offset + i * type.bytes, le);
        const val = (type.bigint ? Number(raw) : raw) * slope + inter;
        outView.setFloat32(544 + i * 4, Number.isFinite(val) ? val : fillValue, le);
      }
    }
    noticeParts.push(`Converted ${convertName} to float32 in ${label}.`);
  } else {
    out = new Uint8Array(bytes);
    const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const rawFill = slope !== 0 ? (fillValue - inter) / slope : fillValue;
    const fillRaw = Number.isFinite(rawFill) ? rawFill : 0;
    for (let i = 0; i < count; i += 1) {
      const raw = outView[type.read](offset + i * type.bytes, le);
      const val = (type.bigint ? Number(raw) : raw) * slope + inter;
      if (!Number.isFinite(val)) {
        outView[type.write](offset + i * type.bytes, fillRaw, le);
      }
    }
  }
  if (nonFiniteCount > 0) {
    const noun = nonFiniteCount === 1 ? 'voxel' : 'voxels';
    noticeParts.push(`Replaced ${nonFiniteCount} non-finite ${noun} with ${formatFillValue(fillValue)} in ${label}.`);
  }
  return { bytes: out, sanitized: true, nonFiniteCount, notice: noticeParts.join(' ') };
}

export async function validateFireantsInput(bufferLike, label = 'The image') {
  return prepareFireantsInput(bufferLike, label);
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
    const raw = view[type.read](offset + i * type.bytes, le);
    const val = (type.bigint ? Number(raw) : raw) * slope + inter;
    if (!Number.isFinite(val)) {
      throw new Error('The FireANTs engine produced non-finite voxels (NaN or Infinity); check the input images and processing log.');
    }
  }
}

/**
 * Extract the last stage's NCC metric from the cfireants log (more negative is better).
 */
export function finalNcc(log) {
  if (!log) return null;
  const values = [...String(log).matchAll(/^\s*\w+: [\d.]+s \(NCC (-?\d+(?:\.\d+)?)\)/gm)].map((match) => Number(match[1]));
  return values.length ? values.at(-1) : null;
}

/** Assess the last complete physical-space affine logged by cfireants (verbose >= 2). */
export function assessAffine(log) {
  const lines = String(log ?? '').split(/\r?\n/);
  for (let i = lines.length - 4; i >= 0; i -= 1) {
    if (!/Affine \(physical space\)/.test(lines[i])) continue;
    const rows = [];
    for (let r = 1; r <= 3 && i + r < lines.length; r += 1) {
      const nums = lines[i + r].match(/-?(?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|\b(?:nan|inf(?:inity)?)\b)/gi);
      if (nums && nums.length >= 3) rows.push(nums.map(Number));
    }
    if (rows.length !== 3) continue;
    if (!rows.every((row) => row.slice(0, 4).every(Number.isFinite))) {
      return { rotationDeg: null, warning: 'Warning: the registration produced a non-finite affine. Check the input images and alignment.' };
    }
    // The trace formula requires a rotation. For A = U S Vᵀ, the polar factor U Vᵀ
    // removes both stretch and shear. A reflection has no proper polar rotation.
    const linear = rows.map((row) => row.slice(0, 3));
    const affine = new Matrix(linear);
    const svd = new SingularValueDecomposition(affine);
    const det = determinant(affine);
    if (svd.rank < 3 || det <= 0) {
      const issue = svd.rank < 3 || det === 0 ? 'collapsed' : 'mirrored';
      return { rotationDeg: null, warning: `Warning: the registered image is ${issue}. Check the input orientations and alignment.` };
    }
    const { leftSingularVectors: u, rightSingularVectors: v } = svd;
    const trace = u.mmul(v.transpose()).trace();
    const cosTheta = Math.max(-1, Math.min(1, (trace - 1) / 2));
    const rotationDeg = (Math.acos(cosTheta) * 180) / Math.PI;
    return { rotationDeg, warning: rotationWarningMessage(rotationDeg) };
  }
  return { rotationDeg: null, warning: null };
}

export function parseAffineRotationDeg(log) {
  return assessAffine(log).rotationDeg;
}

/**
 * Choose between a primary (--try-identity) run with a suspect affine and a
 * retry (--no-moments) run started from scanner identity alone. Prefers the retry when it reduces
 * the rotation angle without materially degrading similarity (NCC, where lower is better).
 */
export function choosePlausibleRegistration(primary, retry) {
  if (!retry || retry.rotationDeg === null) return { winner: 'primary', selected: primary };
  if (primary.rotationDeg === null) return { winner: 'retry', selected: retry };
  const retryPlausible = retry.rotationDeg <= MAX_PLAUSIBLE_ROTATION_DEG;
  const primaryPlausible = primary.rotationDeg <= MAX_PLAUSIBLE_ROTATION_DEG;
  const nccTolerance = retryPlausible && !primaryPlausible ? 0.1 : 0.05;
  const nccAcceptable =
    primary.ncc === null || retry.ncc === null || retry.ncc <= primary.ncc + nccTolerance;
  if (retry.rotationDeg < primary.rotationDeg && nccAcceptable) {
    return { winner: 'retry', selected: retry };
  }
  return { winner: 'primary', selected: primary };
}

/**
 * Format a clear user-facing warning when the final affine rotation exceeds the plausible limit.
 */
export function rotationWarningMessage(rotationDeg) {
  if (rotationDeg === null || !Number.isFinite(rotationDeg) || rotationDeg <= MAX_PLAUSIBLE_ROTATION_DEG) {
    return null;
  }
  return `Warning: affine rotation from scanner position is ${rotationDeg.toFixed(1)}° (limit ${MAX_PLAUSIBLE_ROTATION_DEG}°); the registered image is likely turned or misaligned.`;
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
