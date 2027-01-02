// NIfTI-1 header validation, NaN sanitization, sform-to-qform harmonization (via @neurodesk/nifti-io),
// and WASM C++ exception decoding shared by @neurodesk/registration and its callers.
import {
  SHEARED_SFORM_MESSAGE,
  affineToQuaternion,
  inspectAndHarmonizeNifti,
  isOrthonormalAffine,
  parseNifti1Header,
} from '@neurodesk/nifti-io';

export {
  SHEARED_SFORM_MESSAGE,
  affineToQuaternion,
  isOrthonormalAffine,
  parseNifti1Header,
};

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

function toUint8(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(0);
}

/**
 * Validate, sanitize non-finite voxels (replacing NaN/Inf with 0), and harmonize conflicting
 * sform/qform headers before ITK reads an uncompressed NIfTI-1 volume.
 * Non-NIfTI buffers are returned unchanged so unit tests using stub buffers keep working.
 */
export function prepareNiftiForItk(
  bufferLike,
  { label = 'The image', allowConstant = true, sanitizeNonFinite = true } = {},
) {
  const bytes = toUint8(bufferLike);
  const header = parseNifti1Header(bytes);
  if (!header) {
    return { bytes, harmonized: false, shearedWithQform: false, nonFiniteCount: 0, notices: [] };
  }
  const { view, littleEndian, dims, datatype, voxOffset, sclSlope, sclInter } = header;
  const rank = Math.max(1, Math.min(7, dims[0]));
  let frames = 1;
  for (let d = 4; d <= rank; d += 1) frames *= Math.max(1, dims[d]);
  if (frames > 1) {
    throw new Error(`${label} has ${frames} volumes (4D). Extract a single 3D volume first.`);
  }
  if (rank < 3 || dims[1] < 1 || dims[2] < 1 || dims[3] < 1) {
    throw new Error(`${label} is not a 3D volume.`);
  }

  const harm = inspectAndHarmonizeNifti(bytes, label, {
    noticeVerb: 'rewritten',
    noticeSuffix: '; set qform equal to sform before applying exported transforms with native ANTs',
  });
  let out = harm.bytes;
  const notices = [...harm.notices];
  const { harmonized, shearedWithQform } = harm;

  let nonFiniteCount = 0;
  const needVoxelScan = !allowConstant || (sanitizeNonFinite && (datatype === 16 || datatype === 64));
  if (needVoxelScan) {
    const type = SCALAR_TYPES[datatype];
    if (!type) {
      throw new Error(`${label} uses unsupported NIfTI datatype ${datatype}. Choose a scalar 3D image.`);
    }
    const offset = Math.ceil(voxOffset);
    const count = dims[1] * dims[2] * dims[3];
    if (!Number.isSafeInteger(offset) || offset < 348 || offset + count * type.bytes > view.byteLength) {
      throw new Error(`${label} has truncated or invalid NIfTI voxel data.`);
    }
    const scaled = Number.isFinite(sclSlope) && sclSlope !== 0;
    const slope = scaled ? sclSlope : 1;
    const inter = scaled && Number.isFinite(sclInter) ? sclInter : 0;
    let min = Infinity;
    let max = -Infinity;
    let finiteCount = 0;
    for (let i = 0; i < count; i += 1) {
      const raw = view[type.read](offset + i * type.bytes, littleEndian);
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
    if (!allowConstant && !hasVariation) {
      const valueText = finiteCount > 0 ? ` (all finite voxels equal ${min})` : ' (no finite voxels)';
      throw new Error(`${label} has no finite intensity variation${valueText} and cannot be registered.`);
    }
    if (nonFiniteCount > 0 && sanitizeNonFinite) {
      out = out === bytes ? new Uint8Array(bytes) : out;
      const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const rawFill = slope !== 0 ? (fillValue - inter) / slope : fillValue;
      const fillRaw = Number.isFinite(rawFill) ? rawFill : 0;
      for (let i = 0; i < count; i += 1) {
        const raw = outView[type.read](offset + i * type.bytes, littleEndian);
        const val = (type.bigint ? Number(raw) : raw) * slope + inter;
        if (!Number.isFinite(val)) {
          outView[type.write](offset + i * type.bytes, fillRaw, littleEndian);
        }
      }
      const noun = nonFiniteCount === 1 ? 'voxel' : 'voxels';
      const fillLabel = Number.isInteger(fillValue) ? String(fillValue) : String(Number(fillValue.toFixed(2)));
      notices.push(`Replaced ${nonFiniteCount} non-finite ${noun} with ${fillLabel} in ${label}.`);
    }
  }

  return { bytes: out, harmonized, shearedWithQform, nonFiniteCount, notices };
}

export function harmonizeNiftiSform(bufferLike) {
  return prepareNiftiForItk(bufferLike, { allowConstant: true, sanitizeNonFinite: false }).bytes;
}

export function validateNifti3D(bufferLike, options = {}) {
  return prepareNiftiForItk(bufferLike, options);
}

function readLibcxxString(u8, view, addr) {
  if (addr < 1024 || addr + 12 > u8.length) return null;
  const word2 = view.getUint32(addr + 8, true);
  if (word2 & 0x80000000) {
    const ptr = view.getUint32(addr, true);
    const len = view.getUint32(addr + 4, true);
    if (ptr > 1024 && len > 0 && len < 4096 && ptr + len <= u8.length) {
      return new TextDecoder().decode(u8.subarray(ptr, ptr + len));
    }
    return null;
  }
  const len = u8[addr + 11];
  if (len > 0 && len <= 11) {
    return new TextDecoder().decode(u8.subarray(addr, addr + len));
  }
  return null;
}

function isPrintableAscii(text) {
  return typeof text === 'string' && text.length >= 4 && /^[\x20-\x7e\r\n\t]+$/.test(text);
}

/**
 * Decode a thrown Emscripten wasm32 C++ exception pointer (itk::ExceptionObject or
 * std::runtime_error under libc++) into its human-readable message, or null if unreadable.
 */
export function decodeCppException(heap, ptr) {
  if (!(heap instanceof Uint8Array) || !Number.isInteger(ptr) || ptr < 1024 || ptr + 16 > heap.length) {
    return null;
  }
  const view = new DataView(heap.buffer, heap.byteOffset, heap.byteLength);
  const inner = view.getUint32(ptr + 4, true);
  if (inner < 1024 || inner + 16 > heap.length) return null;

  if (inner + 52 <= heap.length) {
    for (const offset of [12, 40]) {
      const candidate = readLibcxxString(heap, view, inner + offset);
      if (isPrintableAscii(candidate)) return candidate.trim();
    }
  }
  const nul = heap.indexOf(0, inner);
  if (nul > inner && nul - inner < 2048) {
    const candidate = new TextDecoder().decode(heap.subarray(inner, nul));
    if (isPrintableAscii(candidate)) return candidate.trim();
  }
  return null;
}

function lastStderrLine(module) {
  const raw = module?.getModuleStderr?.();
  if (typeof raw !== 'string') return null;
  const cleaned = raw.startsWith('null') ? raw.slice(4) : raw;
  const lines = cleaned.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? null;
}

/**
 * Convert any caught Emscripten callMain failure into an Error with a readable message.
 * Preserves existing Error instances verbatim.
 */
export function formatKernelError(failure, module, fallback = 'ANTs failed with an internal error. See processing log.') {
  if (failure instanceof Error) return failure;
  if (typeof failure === 'number') {
    const decoded =
      decodeCppException(module?.HEAPU8, failure)
      || (typeof module?.getExceptionMessage === 'function' ? String(module.getExceptionMessage(failure) || '') : '')
      || lastStderrLine(module);
    if (decoded) {
      if (/no orthonormal definition found/i.test(decoded)) {
        return new Error(SHEARED_SFORM_MESSAGE);
      }
      if (/total mass of the image was zero/i.test(decoded)) {
        return new Error('Image has no intensity variation (zero total mass) and cannot be registered.');
      }
      return new Error(decoded.replace(/\s+/g, ' ').trim());
    }
    return new Error(fallback);
  }
  return new Error(String(failure || fallback));
}
