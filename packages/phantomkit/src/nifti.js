/**
 * Pure-JS NIfTI-1 reader, writer, world-space affine inverter, nearest-neighbor
 * label regridder, 4D/single-slice helpers, and PET foreground mask builder.
 * Works identically in Node >= 22 and modern browsers/workers without dependencies.
 */

const NIFTI_HEADER_SIZE = 348;
const NIFTI_VOX_OFFSET = 352;

const DT_UINT8 = 2;
const DT_INT16 = 4;
const DT_INT32 = 8;
const DT_FLOAT32 = 16;
const DT_FLOAT64 = 64;
const DT_INT8 = 256;
const DT_UINT16 = 512;
const DT_UINT32 = 768;

export function isGzip(bytes) {
  return bytes && bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export async function gunzipBytes(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isGzip(input)) {
    return input;
  }
  const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gzipBytes(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const stream = new Blob([input]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function buildQformAffine(view, pixdim, littleEndian) {
  const b = view.getFloat32(256, littleEndian);
  const c = view.getFloat32(260, littleEndian);
  const d = view.getFloat32(264, littleEndian);
  const qx = view.getFloat32(268, littleEndian);
  const qy = view.getFloat32(272, littleEndian);
  const qz = view.getFloat32(276, littleEndian);
  const qfac = pixdim[0] < 0 ? -1 : 1;
  const aSq = 1 - (b * b + c * c + d * d);
  const a = aSq > 0 ? Math.sqrt(aSq) : 0;

  const r11 = a * a + b * b - c * c - d * d;
  const r12 = 2 * (b * c - a * d);
  const r13 = 2 * (b * d + a * c);
  const r21 = 2 * (b * c + a * d);
  const r22 = a * a + c * c - b * b - d * d;
  const r23 = 2 * (c * d - a * b);
  const r31 = 2 * (b * d - a * c);
  const r32 = 2 * (c * d + a * b);
  const r33 = a * a + d * d - b * b - c * c;

  const dx = pixdim[1] || 1;
  const dy = pixdim[2] || 1;
  const dz = (pixdim[3] || 1) * qfac;

  return [
    r11 * dx, r12 * dy, r13 * dz, qx,
    r21 * dx, r22 * dy, r23 * dz, qy,
    r31 * dx, r32 * dy, r33 * dz, qz,
    0, 0, 0, 1,
  ];
}

function buildSformAffine(view, littleEndian) {
  const m = new Array(16).fill(0);
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      m[row * 4 + col] = view.getFloat32(280 + (row * 4 + col) * 4, littleEndian);
    }
  }
  m[15] = 1;
  return m;
}

export function invertAffine4x4(m) {
  // Affine matrix with bottom row [0, 0, 0, 1]: invert 3x3 linear block + translation.
  const a00 = m[0]; const a01 = m[1]; const a02 = m[2]; const tx = m[3];
  const a10 = m[4]; const a11 = m[5]; const a12 = m[6]; const ty = m[7];
  const a20 = m[8]; const a21 = m[9]; const a22 = m[10]; const tz = m[11];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    throw new Error('Singular NIfTI affine matrix cannot be inverted.');
  }
  const invDet = 1 / det;

  const i00 = c00 * invDet; const i01 = c10 * invDet; const i02 = c20 * invDet;
  const i10 = c01 * invDet; const i11 = c11 * invDet; const i12 = c21 * invDet;
  const i20 = c02 * invDet; const i21 = c12 * invDet; const i22 = c22 * invDet;

  return [
    i00, i01, i02, -(i00 * tx + i01 * ty + i02 * tz),
    i10, i11, i12, -(i10 * tx + i11 * ty + i12 * tz),
    i20, i21, i22, -(i20 * tx + i21 * ty + i22 * tz),
    0, 0, 0, 1,
  ];
}

export function multiplyAffine4x4(a, b) {
  const out = new Array(16).fill(0);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      out[r * 4 + c] =
        a[r * 4 + 0] * b[0 * 4 + c] +
        a[r * 4 + 1] * b[1 * 4 + c] +
        a[r * 4 + 2] * b[2 * 4 + c] +
        a[r * 4 + 3] * b[3 * 4 + c];
    }
  }
  return out;
}

export function decodeNiftiHeader(rawBytes) {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  if (bytes.length < NIFTI_HEADER_SIZE) {
    throw new Error('Input is too small to be a NIfTI-1 file.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let littleEndian = true;
  const sizeLE = view.getInt32(0, true);
  const sizeBE = view.getInt32(0, false);
  if (sizeLE === NIFTI_HEADER_SIZE) {
    littleEndian = true;
  } else if (sizeBE === NIFTI_HEADER_SIZE) {
    littleEndian = false;
  } else {
    throw new Error(`Unsupported NIfTI header size (${sizeLE}); only NIfTI-1 is supported.`);
  }

  const ndim = view.getInt16(40, littleEndian);
  const dims = [
    Math.max(1, view.getInt16(42, littleEndian)),
    Math.max(1, view.getInt16(44, littleEndian)),
    Math.max(1, view.getInt16(46, littleEndian)),
    ndim >= 4 ? Math.max(1, view.getInt16(48, littleEndian)) : 1,
  ];
  const datatype = view.getInt16(70, littleEndian);
  const bitpix = view.getInt16(72, littleEndian);
  const pixdim = [
    view.getFloat32(76, littleEndian),
    view.getFloat32(80, littleEndian),
    view.getFloat32(84, littleEndian),
    view.getFloat32(88, littleEndian),
    view.getFloat32(92, littleEndian),
  ];
  const voxOffset = Math.max(NIFTI_HEADER_SIZE, Math.floor(view.getFloat32(108, littleEndian) || NIFTI_VOX_OFFSET));
  const sclSlopeRaw = view.getFloat32(112, littleEndian);
  const sclInterRaw = view.getFloat32(116, littleEndian);
  // NIfTI-1 spec: if scl_slope == 0 (or non-finite), ignore BOTH scl_slope and scl_inter.
  const hasValidSlope = Number.isFinite(sclSlopeRaw) && sclSlopeRaw !== 0;
  const sclSlope = hasValidSlope ? sclSlopeRaw : 1;
  const sclInter = hasValidSlope && Number.isFinite(sclInterRaw) ? sclInterRaw : 0;
  const xyztUnits = bytes[123] & 0x07;
  const spatialScaleToMm = xyztUnits === 1 ? 1000 : xyztUnits === 3 ? 0.001 : 1;
  const qformCode = view.getInt16(252, littleEndian);
  const sformCode = view.getInt16(254, littleEndian);

  let affine;
  if (sformCode > 0) {
    affine = buildSformAffine(view, littleEndian);
  } else if (qformCode > 0) {
    affine = buildQformAffine(view, pixdim, littleEndian);
  } else {
    affine = [
      pixdim[1] || 1, 0, 0, 0,
      0, pixdim[2] || 1, 0, 0,
      0, 0, pixdim[3] || 1, 0,
      0, 0, 0, 1,
    ];
  }
  if (spatialScaleToMm !== 1) {
    for (let i = 0; i < 12; i += 1) {
      affine[i] *= spatialScaleToMm;
    }
    pixdim[1] *= spatialScaleToMm;
    pixdim[2] *= spatialScaleToMm;
    pixdim[3] *= spatialScaleToMm;
  }

  return {
    ndim,
    dims,
    pixdim,
    datatype,
    bitpix,
    voxOffset,
    sclSlope,
    sclInter,
    xyztUnits,
    qformCode,
    sformCode,
    affine,
    littleEndian,
    rawHeader: bytes.slice(0, NIFTI_HEADER_SIZE),
  };
}

export async function decodeNifti(maybeGzipped) {
  const bytes = await gunzipBytes(maybeGzipped);
  const header = decodeNiftiHeader(bytes);
  const totalVoxels = header.dims[0] * header.dims[1] * header.dims[2] * header.dims[3];
  const view = new DataView(bytes.buffer, bytes.byteOffset + header.voxOffset);
  const le = header.littleEndian;
  const data = new Float32Array(totalVoxels);
  const slope = header.sclSlope;
  const inter = header.sclInter;
  const applyScale = slope !== 1 || inter !== 0;

  switch (header.datatype) {
    case DT_UINT8:
      for (let i = 0; i < totalVoxels; i += 1) {
        const v = view.getUint8(i);
        data[i] = applyScale ? v * slope + inter : v;
      }
      break;
    case DT_INT8:
      for (let i = 0; i < totalVoxels; i += 1) {
        const v = view.getInt8(i);
        data[i] = applyScale ? v * slope + inter : v;
      }
      break;
    case DT_INT16:
      for (let i = 0; i < totalVoxels; i += 1) {
        const v = view.getInt16(i * 2, le);
        data[i] = applyScale ? v * slope + inter : v;
      }
      break;
    case DT_UINT16:
      for (let i = 0; i < totalVoxels; i += 1) {
        const v = view.getUint16(i * 2, le);
        data[i] = applyScale ? v * slope + inter : v;
      }
      break;
    case DT_INT32:
      for (let i = 0; i < totalVoxels; i += 1) {
        const v = view.getInt32(i * 4, le);
        data[i] = applyScale ? v * slope + inter : v;
      }
      break;
    case DT_UINT32:
      for (let i = 0; i < totalVoxels; i += 1) {
        const v = view.getUint32(i * 4, le);
        data[i] = applyScale ? v * slope + inter : v;
      }
      break;
    case DT_FLOAT32:
      for (let i = 0; i < totalVoxels; i += 1) {
        const v = view.getFloat32(i * 4, le);
        data[i] = applyScale ? v * slope + inter : v;
      }
      break;
    case DT_FLOAT64:
      for (let i = 0; i < totalVoxels; i += 1) {
        const v = view.getFloat64(i * 8, le);
        data[i] = applyScale ? v * slope + inter : v;
      }
      break;
    default:
      throw new Error(`Unsupported NIfTI datatype code ${header.datatype}.`);
  }

  return {
    ...header,
    data,
  };
}

function makeBaseHeaderFromTemplate(referenceHeader, dims, datatype, bitpix, calMax = 0) {
  const out = new Uint8Array(NIFTI_VOX_OFFSET);
  if (referenceHeader.rawHeader && referenceHeader.littleEndian) {
    out.set(referenceHeader.rawHeader.subarray(0, NIFTI_HEADER_SIZE), 0);
  }
  const view = new DataView(out.buffer);
  view.setInt32(0, NIFTI_HEADER_SIZE, true);
  const ndim = dims[3] > 1 ? 4 : 3;
  view.setInt16(40, ndim, true);
  view.setInt16(42, dims[0], true);
  view.setInt16(44, dims[1], true);
  view.setInt16(46, dims[2], true);
  view.setInt16(48, dims[3] > 1 ? dims[3] : 1, true);
  view.setInt16(50, 1, true);
  view.setInt16(52, 1, true);
  view.setInt16(54, 1, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bitpix, true);
  if (referenceHeader.pixdim) {
    view.setFloat32(76, referenceHeader.pixdim[0] || 1, true);
    view.setFloat32(80, referenceHeader.pixdim[1] || 1, true);
    view.setFloat32(84, referenceHeader.pixdim[2] || 1, true);
    view.setFloat32(88, referenceHeader.pixdim[3] || 1, true);
  }
  view.setFloat32(108, NIFTI_VOX_OFFSET, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  // Set spatial units to mm (code 2), preserving temporal unit bits.
  out[123] = (out[123] & ~0x07) | 2;
  view.setFloat32(124, calMax, true);
  view.setFloat32(128, 0, true);
  // Clear qform so ITK/ANTs and JS both read the exact same sform in mm (prevents qform/sform drift on padded/derived outputs).
  view.setInt16(252, 0, true);
  for (let off = 256; off <= 276; off += 4) {
    view.setFloat32(off, 0, true);
  }
  if (referenceHeader.affine) {
    view.setInt16(254, Math.max(1, referenceHeader.sformCode || 1), true);
    for (let row = 0; row < 3; row += 1) {
      for (let col = 0; col < 4; col += 1) {
        view.setFloat32(280 + (row * 4 + col) * 4, referenceHeader.affine[row * 4 + col], true);
      }
    }
  }
  // NIfTI-1 magic "n+1\0"
  out[344] = 0x6e;
  out[345] = 0x2b;
  out[346] = 0x31;
  out[347] = 0x00;
  return out;
}

export function writeUint8Nifti(referenceHeader, voxels, calMax = 0) {
  const dims = [referenceHeader.dims[0], referenceHeader.dims[1], referenceHeader.dims[2], 1];
  const nvox = dims[0] * dims[1] * dims[2];
  if (voxels.length !== nvox) {
    throw new Error(`Expected ${nvox} uint8 voxels, got ${voxels.length}.`);
  }
  const headerBytes = makeBaseHeaderFromTemplate(referenceHeader, dims, DT_UINT8, 8, calMax);
  const out = new Uint8Array(NIFTI_VOX_OFFSET + nvox);
  out.set(headerBytes, 0);
  out.set(voxels, NIFTI_VOX_OFFSET);
  return out;
}

export function writeFloat32Nifti(referenceHeader, voxels, dimsOverride = null) {
  const dims = dimsOverride || [referenceHeader.dims[0], referenceHeader.dims[1], referenceHeader.dims[2], 1];
  const nvox = dims[0] * dims[1] * dims[2] * (dims[3] || 1);
  if (voxels.length !== nvox) {
    throw new Error(`Expected ${nvox} float32 voxels, got ${voxels.length}.`);
  }
  const headerBytes = makeBaseHeaderFromTemplate(referenceHeader, dims, DT_FLOAT32, 32, 0);
  const out = new Uint8Array(NIFTI_VOX_OFFSET + nvox * 4);
  out.set(headerBytes, 0);
  const view = new DataView(out.buffer, NIFTI_VOX_OFFSET);
  for (let i = 0; i < nvox; i += 1) {
    view.setFloat32(i * 4, voxels[i], true);
  }
  return out;
}

/**
 * Combine pairwise-disjoint binary vial masks into a single UINT8 labeled NIfTI volume
 * (0 = background, 1..N = vialNames[0..N-1]).
 */
export async function combineVialMasks(maskEntries) {
  if (!maskEntries.length) {
    throw new Error('At least one vial mask is required.');
  }
  let refHeader = null;
  let combined = null;
  const counts = {};

  for (let idx = 0; idx < maskEntries.length; idx += 1) {
    const { vial, bytes } = maskEntries[idx];
    const decoded = await decodeNifti(bytes);
    const nvox = decoded.dims[0] * decoded.dims[1] * decoded.dims[2];
    if (!refHeader) {
      refHeader = decoded;
      combined = new Uint8Array(nvox);
    } else if (
      decoded.dims[0] !== refHeader.dims[0] ||
      decoded.dims[1] !== refHeader.dims[1] ||
      decoded.dims[2] !== refHeader.dims[2]
    ) {
      throw new Error(`Vial mask ${vial} dims ${decoded.dims.slice(0, 3)} do not match ${refHeader.dims.slice(0, 3)}.`);
    }
    const label = idx + 1;
    let count = 0;
    for (let i = 0; i < nvox; i += 1) {
      if (decoded.data[i] > 0.5) {
        combined[i] = label;
        count += 1;
      }
    }
    counts[vial] = count;
  }

  return {
    header: refHeader,
    labels: combined,
    counts,
    niftiBytes: writeUint8Nifti(refHeader, combined, maskEntries.length),
  };
}

/**
 * Nearest-neighbor world-space regridding of an integer label volume onto a target volume's grid.
 * Equivalent to MRtrix3 `mrgrid -template target label regrid -interp nearest`.
 */
export function regridLabelsNearest(sourceVolume, targetHeader) {
  const [sx, sy, sz] = sourceVolume.dims;
  const [tx, ty, tz] = targetHeader.dims;
  const sameGrid =
    sx === tx &&
    sy === ty &&
    sz === tz &&
    sourceVolume.affine.every((v, i) => Math.abs(v - targetHeader.affine[i]) < 1e-4);

  const nvoxTarget = tx * ty * tz;
  const out = new Uint8Array(nvoxTarget);
  if (sameGrid) {
    for (let i = 0; i < nvoxTarget; i += 1) {
      out[i] = Math.round(sourceVolume.data[i]);
    }
    return out;
  }

  const invSource = invertAffine4x4(sourceVolume.affine);
  const t2s = multiplyAffine4x4(invSource, targetHeader.affine);
  const m00 = t2s[0]; const m01 = t2s[1]; const m02 = t2s[2]; const m03 = t2s[3];
  const m10 = t2s[4]; const m11 = t2s[5]; const m12 = t2s[6]; const m13 = t2s[7];
  const m20 = t2s[8]; const m21 = t2s[9]; const m22 = t2s[10]; const m23 = t2s[11];

  const sliceStride = sx * sy;
  const src = sourceVolume.data;
  let dstIdx = 0;
  for (let k = 0; k < tz; k += 1) {
    const xk = m02 * k + m03;
    const yk = m12 * k + m13;
    const zk = m22 * k + m23;
    for (let j = 0; j < ty; j += 1) {
      const xjk = m01 * j + xk;
      const yjk = m11 * j + yk;
      const zjk = m21 * j + zk;
      for (let i = 0; i < tx; i += 1) {
        const si = Math.round(m00 * i + xjk);
        const sj = Math.round(m10 * i + yjk);
        const sk = Math.round(m20 * i + zjk);
        if (si >= 0 && si < sx && sj >= 0 && sj < sy && sk >= 0 && sk < sz) {
          out[dstIdx] = Math.round(src[si + sj * sx + sk * sliceStride]);
        }
        dstIdx += 1;
      }
    }
  }
  return out;
}

/**
 * Nearest-neighbor world-space regridding of a scalar 3D volume onto a target volume's grid.
 */
export function regridVolumeNearest(sourceVolume, targetHeader) {
  const [sx, sy, sz] = sourceVolume.dims;
  const [tx, ty, tz] = targetHeader.dims;
  const sameGrid =
    sx === tx &&
    sy === ty &&
    sz === tz &&
    sourceVolume.affine.every((v, i) => Math.abs(v - targetHeader.affine[i]) < 1e-4);

  const nvoxTarget = tx * ty * tz;
  if (sameGrid) {
    return Float32Array.from(sourceVolume.data.subarray(0, nvoxTarget));
  }

  const out = new Float32Array(nvoxTarget);
  const invSource = invertAffine4x4(sourceVolume.affine);
  const t2s = multiplyAffine4x4(invSource, targetHeader.affine);
  const [m00, m01, m02, m03, m10, m11, m12, m13, m20, m21, m22, m23] = t2s;

  const sliceStride = sx * sy;
  const src = sourceVolume.data;
  let dstIdx = 0;
  for (let k = 0; k < tz; k += 1) {
    const xk = m02 * k + m03;
    const yk = m12 * k + m13;
    const zk = m22 * k + m23;
    for (let j = 0; j < ty; j += 1) {
      const xjk = m01 * j + xk;
      const yjk = m11 * j + yk;
      const zjk = m21 * j + zk;
      for (let i = 0; i < tx; i += 1) {
        const si = Math.round(m00 * i + xjk);
        const sj = Math.round(m10 * i + yjk);
        const sk = Math.round(m20 * i + zjk);
        if (si >= 0 && si < sx && sj >= 0 && sj < sy && sk >= 0 && sk < sz) {
          out[dstIdx] = src[si + sj * sx + sk * sliceStride];
        }
        dstIdx += 1;
      }
    }
  }
  return out;
}

/**
 * Extract a single 3D volume from a 3D or 4D decoded NIfTI volume as uncompressed float32 NIfTI bytes.
 */
export function extract3dVolume(decoded, volumeIndex = 0) {
  const [nx, ny, nz, nt] = decoded.dims;
  const nVols = Math.max(1, nt || 1);
  if (volumeIndex < 0 || volumeIndex >= nVols) {
    throw new Error(`volumeIndex ${volumeIndex} out of bounds for ${nVols} volumes.`);
  }
  const nvox = nx * ny * nz;
  const slice = decoded.data.subarray(volumeIndex * nvox, (volumeIndex + 1) * nvox);
  return writeFloat32Nifti(decoded, slice, [nx, ny, nz, 1]);
}

/**
 * Pad any single-slice axis (size === 1) symmetrically to 3 slices so 3D ITK/ANTs routines accept it.
 */
export function padSingleSliceVolume(decoded) {
  const [nx, ny, nz] = decoded.dims;
  if (nx >= 2 && ny >= 2 && nz >= 2) {
    return {
      padded: false,
      niftiBytes: extract3dVolume(decoded, 0),
    };
  }
  const px = nx === 1 ? 1 : 0;
  const py = ny === 1 ? 1 : 0;
  const pz = nz === 1 ? 1 : 0;
  const nx2 = nx + 2 * px;
  const ny2 = ny + 2 * py;
  const nz2 = nz + 2 * pz;
  const out = new Float32Array(nx2 * ny2 * nz2);
  for (let k = 0; k < nz; k += 1) {
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const val = decoded.data[i + j * nx + k * nx * ny];
        for (let dk = -pz; dk <= pz; dk += 1) {
          for (let dj = -py; dj <= py; dj += 1) {
            for (let di = -px; di <= px; di += 1) {
              const idx = (i + px + di) + (j + py + dj) * nx2 + (k + pz + dk) * nx2 * ny2;
              out[idx] = val;
            }
          }
        }
      }
    }
  }
  const affine = [...decoded.affine];
  affine[3] -= affine[0] * px + affine[1] * py + affine[2] * pz;
  affine[7] -= affine[4] * px + affine[5] * py + affine[6] * pz;
  affine[11] -= affine[8] * px + affine[9] * py + affine[10] * pz;
  const header = { ...decoded, dims: [nx2, ny2, nz2, 1], affine };
  return {
    padded: true,
    niftiBytes: writeFloat32Nifti(header, out, [nx2, ny2, nz2, 1]),
  };
}

/**
 * Build max-normalized PET image and binary foreground mask (norm > threshold),
 * mirroring upstream phantomkit/pet_processing.py steps 2-3.
 */
export function buildPetMovingMask(decoded, threshold = 0.15) {
  const [nx, ny, nz] = decoded.dims;
  const nvox = nx * ny * nz;
  let maxVal = -Infinity;
  for (let i = 0; i < nvox; i += 1) {
    const v = decoded.data[i];
    if (Number.isFinite(v) && v > maxVal) {
      maxVal = v;
    }
  }
  if (!Number.isFinite(maxVal) || maxVal <= 0) {
    throw new Error('PET image has no positive signal values for foreground mask generation.');
  }
  const normalised = new Float32Array(nvox);
  const mask = new Uint8Array(nvox);
  let maskVoxels = 0;
  for (let i = 0; i < nvox; i += 1) {
    const n = decoded.data[i] / maxVal;
    normalised[i] = Number.isFinite(n) ? n : 0;
    if (normalised[i] > threshold) {
      mask[i] = 1;
      maskVoxels += 1;
    }
  }
  return {
    maxVal,
    maskVoxels,
    normalisedNifti: writeFloat32Nifti(decoded, normalised, [nx, ny, nz, 1]),
    maskNifti: writeUint8Nifti(decoded, mask, 1),
  };
}
