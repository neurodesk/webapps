// NIfTI-1 header validation, sform-to-qform harmonization, and WASM C++ exception decoding
// shared by @neurodesk/registration and its callers. Pure JS, no external dependencies.

const SCALAR_TYPES = Object.freeze({
  2: { method: 'getUint8', bytes: 1 },
  4: { method: 'getInt16', bytes: 2 },
  8: { method: 'getInt32', bytes: 4 },
  16: { method: 'getFloat32', bytes: 4 },
  64: { method: 'getFloat64', bytes: 8 },
  256: { method: 'getInt8', bytes: 1 },
  512: { method: 'getUint16', bytes: 2 },
  768: { method: 'getUint32', bytes: 4 },
});

export const SHEARED_SFORM_MESSAGE =
  'NIfTI sform is not orthonormal (sheared) and there is no qform; resample it to an orthogonal grid.';

function toUint8(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(0);
}

/**
 * Returns { view, littleEndian } when bytes begin with a single-file NIfTI-1 header, else null.
 */
export function parseNifti1Header(bufferLike) {
  const bytes = toUint8(bufferLike);
  if (bytes.byteLength < 348) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let littleEndian;
  if (view.getInt32(0, true) === 348) littleEndian = true;
  else if (view.getInt32(0, false) === 348) littleEndian = false;
  else return null;
  if (bytes[344] !== 0x6e || bytes[345] !== 0x2b || bytes[346] !== 0x31 || bytes[347] !== 0x00) return null;
  const dims = Array.from({ length: 8 }, (_, i) => view.getInt16(40 + i * 2, littleEndian));
  const pixDims = Array.from({ length: 8 }, (_, i) => view.getFloat32(76 + i * 4, littleEndian));
  const datatype = view.getInt16(70, littleEndian);
  const voxOffset = view.getFloat32(108, littleEndian);
  const sclSlope = view.getFloat32(112, littleEndian);
  const sclInter = view.getFloat32(116, littleEndian);
  const qformCode = view.getInt16(252, littleEndian);
  const sformCode = view.getInt16(254, littleEndian);
  const sform = [
    Array.from({ length: 4 }, (_, c) => view.getFloat32(280 + c * 4, littleEndian)),
    Array.from({ length: 4 }, (_, c) => view.getFloat32(296 + c * 4, littleEndian)),
    Array.from({ length: 4 }, (_, c) => view.getFloat32(312 + c * 4, littleEndian)),
  ];
  const qb = view.getFloat32(256, littleEndian);
  const qc = view.getFloat32(260, littleEndian);
  const qd = view.getFloat32(264, littleEndian);
  const qx = view.getFloat32(268, littleEndian);
  const qy = view.getFloat32(272, littleEndian);
  const qz = view.getFloat32(276, littleEndian);
  const sqr = qb * qb + qc * qc + qd * qd;
  const qa = sqr >= 1 ? 0 : Math.sqrt(1 - sqr);
  const qfac = pixDims[0] < 0 ? -1 : 1;
  const rot = [
    [qa * qa + qb * qb - qc * qc - qd * qd, 2 * (qb * qc - qa * qd), 2 * (qb * qd + qa * qc)],
    [2 * (qb * qc + qa * qd), qa * qa + qc * qc - qb * qb - qd * qd, 2 * (qc * qd - qa * qb)],
    [2 * (qb * qd - qa * qc), 2 * (qc * qd + qa * qb), qa * qa + qd * qd - qb * qb - qc * qc],
  ];
  const qform = [
    [rot[0][0] * pixDims[1], rot[0][1] * pixDims[2], rot[0][2] * pixDims[3] * qfac, qx],
    [rot[1][0] * pixDims[1], rot[1][1] * pixDims[2], rot[1][2] * pixDims[3] * qfac, qy],
    [rot[2][0] * pixDims[1], rot[2][1] * pixDims[2], rot[2][2] * pixDims[3] * qfac, qz],
  ];
  return { bytes, view, littleEndian, dims, pixDims, datatype, voxOffset, sclSlope, sclInter, qformCode, sformCode, sform, qform };
}

/**
 * Whether the 3x3 linear part of an affine has positive finite column norms and
 * pairwise orthonormal direction columns within `tol` (matching ITK 5.3+ NiftiImageIO).
 */
export function isOrthonormalAffine(affine, tol = 1e-4) {
  const norms = [0, 1, 2].map((c) => Math.hypot(affine[0][c], affine[1][c], affine[2][c]));
  if (norms.some((n) => !Number.isFinite(n) || n <= 0)) return false;
  const cols = [0, 1, 2].map((c) => [affine[0][c] / norms[c], affine[1][c] / norms[c], affine[2][c] / norms[c]]);
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      const dot = cols[i][0] * cols[j][0] + cols[i][1] * cols[j][1] + cols[i][2] * cols[j][2];
      if (!Number.isFinite(dot) || Math.abs(dot - (i === j ? 1 : 0)) > tol) return false;
    }
  }
  return true;
}

/**
 * Standard NIfTI-1 nifti_mat44_to_quatern decomposition for an orthogonal 3x4 affine.
 */
export function affineToQuaternion(affine) {
  let r11 = affine[0][0];
  let r12 = affine[0][1];
  let r13 = affine[0][2];
  let r21 = affine[1][0];
  let r22 = affine[1][1];
  let r23 = affine[1][2];
  let r31 = affine[2][0];
  let r32 = affine[2][1];
  let r33 = affine[2][2];

  const dx = Math.hypot(r11, r21, r31) || 1;
  const dy = Math.hypot(r12, r22, r32) || 1;
  const dz = Math.hypot(r13, r23, r33) || 1;
  r11 /= dx;
  r21 /= dx;
  r31 /= dx;
  r12 /= dy;
  r22 /= dy;
  r32 /= dy;
  r13 /= dz;
  r23 /= dz;
  r33 /= dz;

  const det = r11 * (r22 * r33 - r23 * r32) - r12 * (r21 * r33 - r23 * r31) + r13 * (r21 * r32 - r22 * r31);
  const qfac = det >= 0 ? 1 : -1;
  if (qfac < 0) {
    r13 = -r13;
    r23 = -r23;
    r33 = -r33;
  }

  let a = r11 + r22 + r33 + 1;
  let b;
  let c;
  let d;
  if (a > 0.5) {
    a = 0.5 * Math.sqrt(a);
    b = 0.25 * (r32 - r23) / a;
    c = 0.25 * (r13 - r31) / a;
    d = 0.25 * (r21 - r12) / a;
  } else {
    const xd = 1 + r11 - (r22 + r33);
    const yd = 1 + r22 - (r11 + r33);
    const zd = 1 + r33 - (r11 + r22);
    if (xd > 1) {
      b = 0.5 * Math.sqrt(xd);
      c = 0.25 * (r12 + r21) / b;
      d = 0.25 * (r13 + r31) / b;
      a = 0.25 * (r32 - r23) / b;
    } else if (yd > 1) {
      c = 0.5 * Math.sqrt(yd);
      b = 0.25 * (r12 + r21) / c;
      d = 0.25 * (r23 + r32) / c;
      a = 0.25 * (r13 - r31) / c;
    } else {
      d = 0.5 * Math.sqrt(Math.max(0, zd));
      b = 0.25 * (r13 + r31) / d;
      c = 0.25 * (r23 + r32) / d;
      a = 0.25 * (r21 - r12) / d;
    }
    if (a < 0) {
      b = -b;
      c = -c;
      d = -d;
    }
  }
  return {
    qfac,
    pixdim: [dx, dy, dz],
    quatern: [b, c, d],
    qoffset: [affine[0][3], affine[1][3], affine[2][3]],
  };
}

/**
 * Harmonize an uncompressed NIfTI-1 buffer so ITK uses the NIfTI-preferred sform when both
 * sform and qform are present and disagree. Agreeing headers and non-NIfTI buffers are returned
 * untouched. Throws on a sheared sform with no qform.
 */
export function harmonizeNiftiSform(bufferLike) {
  const bytes = toUint8(bufferLike);
  const header = parseNifti1Header(bytes);
  if (!header) return bytes;
  const { sformCode, qformCode, sform, qform, pixDims, littleEndian } = header;
  if (sformCode <= 0) return bytes;
  const orthonormal = isOrthonormalAffine(sform);
  if (!orthonormal) {
    if (qformCode <= 0) throw new Error(SHEARED_SFORM_MESSAGE);
    return bytes;
  }
  if (qformCode <= 0) return bytes;

  let agrees = true;
  for (let r = 0; r < 3 && agrees; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      if (Math.abs(sform[r][c] - qform[r][c]) > 1e-4) {
        agrees = false;
        break;
      }
    }
  }
  if (agrees) {
    const norms = [0, 1, 2].map((c) => Math.hypot(sform[0][c], sform[1][c], sform[2][c]));
    if (norms.every((n, i) => Math.abs(n - pixDims[i + 1]) <= 1e-4)) return bytes;
  }

  const out = bytes.slice();
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const { qfac, pixdim, quatern, qoffset } = affineToQuaternion(sform);
  view.setFloat32(76, qfac, littleEndian);
  view.setFloat32(80, pixdim[0], littleEndian);
  view.setFloat32(84, pixdim[1], littleEndian);
  view.setFloat32(88, pixdim[2], littleEndian);
  view.setFloat32(256, quatern[0], littleEndian);
  view.setFloat32(260, quatern[1], littleEndian);
  view.setFloat32(264, quatern[2], littleEndian);
  view.setFloat32(268, qoffset[0], littleEndian);
  view.setFloat32(272, qoffset[1], littleEndian);
  view.setFloat32(276, qoffset[2], littleEndian);
  return out;
}

/**
 * Validate an uncompressed NIfTI-1 3D scalar image before registration or resampling.
 * Non-NIfTI buffers are ignored so callers that test kernel traps on stub buffers keep working.
 */
export function validateNifti3D(
  bufferLike,
  { label = 'The image', allowConstant = true, allowNonFinite = true } = {},
) {
  const header = parseNifti1Header(bufferLike);
  if (!header) return;
  const { view, littleEndian, dims, datatype, voxOffset, sclSlope, sclInter, qformCode, sformCode, sform } = header;
  const rank = Math.max(1, Math.min(7, dims[0]));
  let frames = 1;
  for (let d = 4; d <= rank; d += 1) frames *= Math.max(1, dims[d]);
  if (frames > 1) {
    throw new Error(`${label} has ${frames} volumes (4D). Extract a single 3D volume first.`);
  }
  if (rank < 3 || dims[1] < 1 || dims[2] < 1 || dims[3] < 1) {
    throw new Error(`${label} is not a 3D volume.`);
  }
  if (sformCode > 0 && qformCode <= 0 && !isOrthonormalAffine(sform)) {
    throw new Error(SHEARED_SFORM_MESSAGE);
  }
  if (allowConstant && allowNonFinite) return;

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
  for (let i = 0; i < count; i += 1) {
    const val = view[type.method](offset + i * type.bytes, littleEndian) * slope + inter;
    if (!Number.isFinite(val)) {
      if (!allowNonFinite) {
        throw new Error(`${label} contains non-finite voxels (NaN or Infinity) and cannot be registered.`);
      }
      continue;
    }
    if (val < min) min = val;
    if (val > max) max = val;
  }
  if (!allowConstant && (!Number.isFinite(min) || min === max)) {
    const valueText = Number.isFinite(min) ? ` (all voxels equal ${min})` : '';
    throw new Error(`${label} has no intensity variation${valueText} and cannot be registered.`);
  }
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

  // itk::ExceptionObject stores std::shared_ptr<const ExceptionData> at offset +4,
  // where m_Description is at +12 and m_What is at +40.
  if (inner + 52 <= heap.length) {
    for (const offset of [12, 40]) {
      const candidate = readLibcxxString(heap, view, inner + offset);
      if (isPrintableAscii(candidate)) return candidate.trim();
    }
  }
  // libc++ std::runtime_error stores a refcounted C-string pointer at offset +4.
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
