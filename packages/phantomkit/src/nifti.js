/**
 * Pure-JS NIfTI-1 reader, writer, world-space affine inverter, nearest-neighbor
 * label regridder, 4D/single-slice helpers, and PET foreground mask builder,
 * built on @neurodesk/nifti-io.
 */
import {
  computeQformAffine,
  gzipBytes as sharedGzipBytes,
  inflateGzip,
  invertAffine4x4 as invertAffine4,
  isGzipped,
  multiplyAffine4x4 as multiplyAffine4,
  readNiftiFrames,
} from '@neurodesk/nifti-io';

const NIFTI_HEADER_SIZE = 348;
const NIFTI_VOX_OFFSET = 352;
const DT_UINT8 = 2;
const DT_FLOAT32 = 16;

function flatTo2d(m) {
  return [
    [m[0], m[1], m[2], m[3]],
    [m[4], m[5], m[6], m[7]],
    [m[8], m[9], m[10], m[11]],
    [m[12] ?? 0, m[13] ?? 0, m[14] ?? 0, m[15] ?? 1],
  ];
}

function twoDToFlat(m) {
  return [
    m[0][0], m[0][1], m[0][2], m[0][3],
    m[1][0], m[1][1], m[1][2], m[1][3],
    m[2][0], m[2][1], m[2][2], m[2][3],
    m[3][0], m[3][1], m[3][2], m[3][3],
  ];
}

export function isGzip(bytes) {
  return Boolean(bytes && bytes.length >= 2 && isGzipped(bytes));
}

export function gunzipBytes(bytes) {
  return inflateGzip(bytes);
}

export function gzipBytes(bytes) {
  return sharedGzipBytes(bytes);
}

export function invertAffine4x4(m) {
  const inv = invertAffine4(flatTo2d(m));
  if (!inv) throw new Error('Singular NIfTI affine matrix cannot be inverted.');
  return twoDToFlat(inv);
}

export function multiplyAffine4x4(a, b) {
  return twoDToFlat(multiplyAffine4(flatTo2d(a), flatTo2d(b)));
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
  const hasValidSlope = Number.isFinite(sclSlopeRaw) && sclSlopeRaw !== 0;
  const sclSlope = hasValidSlope ? sclSlopeRaw : 1;
  const sclInter = hasValidSlope && Number.isFinite(sclInterRaw) ? sclInterRaw : 0;
  const xyztUnits = bytes[123] & 0x07;
  const spatialScaleToMm = xyztUnits === 1 ? 1000 : xyztUnits === 3 ? 0.001 : 1;
  const qformCode = view.getInt16(252, littleEndian);
  const sformCode = view.getInt16(254, littleEndian);

  let affine;
  if (sformCode > 0) {
    affine = new Array(16).fill(0);
    for (let row = 0; row < 3; row += 1) {
      for (let col = 0; col < 4; col += 1) {
        affine[row * 4 + col] = view.getFloat32(280 + (row * 4 + col) * 4, littleEndian);
      }
    }
    affine[15] = 1;
  } else if (qformCode > 0) {
    const qMat = computeQformAffine({
      pixdim0: pixdim[0],
      pixDims: [pixdim[1] || 1, pixdim[2] || 1, pixdim[3] || 1],
      quaternB: view.getFloat32(256, littleEndian),
      quaternC: view.getFloat32(260, littleEndian),
      quaternD: view.getFloat32(264, littleEndian),
      qoffsetX: view.getFloat32(268, littleEndian),
      qoffsetY: view.getFloat32(272, littleEndian),
      qoffsetZ: view.getFloat32(276, littleEndian),
      version: 1,
    });
    affine = twoDToFlat(qMat);
  } else {
    affine = [
      pixdim[1] || 1, 0, 0, 0,
      0, pixdim[2] || 1, 0, 0,
      0, 0, pixdim[3] || 1, 0,
      0, 0, 0, 1,
    ];
  }
  if (spatialScaleToMm !== 1) {
    for (let i = 0; i < 12; i += 1) affine[i] *= spatialScaleToMm;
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
  const { data } = readNiftiFrames(bytes, Float32Array);
  return { ...header, data };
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
  out[123] = (out[123] & ~0x07) | 2;
  view.setFloat32(124, calMax, true);
  view.setFloat32(128, 0, true);
  view.setInt16(252, 0, true);
  for (let off = 256; off <= 276; off += 4) view.setFloat32(off, 0, true);
  if (referenceHeader.affine) {
    view.setInt16(254, Math.max(1, referenceHeader.sformCode || 1), true);
    for (let row = 0; row < 3; row += 1) {
      for (let col = 0; col < 4; col += 1) {
        view.setFloat32(280 + (row * 4 + col) * 4, referenceHeader.affine[row * 4 + col], true);
      }
    }
  }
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
      decoded.dims[0] !== refHeader.dims[0]
      || decoded.dims[1] !== refHeader.dims[1]
      || decoded.dims[2] !== refHeader.dims[2]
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

export function regridLabelsNearest(sourceVolume, targetHeader) {
  const [sx, sy, sz] = sourceVolume.dims;
  const [tx, ty, tz] = targetHeader.dims;
  const sameGrid =
    sx === tx
    && sy === ty
    && sz === tz
    && sourceVolume.affine.every((v, i) => Math.abs(v - targetHeader.affine[i]) < 1e-4);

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
          out[dstIdx] = Math.round(src[si + sj * sx + sk * sliceStride]);
        }
        dstIdx += 1;
      }
    }
  }
  return out;
}

export function regridVolumeNearest(sourceVolume, targetHeader) {
  const [sx, sy, sz] = sourceVolume.dims;
  const [tx, ty, tz] = targetHeader.dims;
  const sameGrid =
    sx === tx
    && sy === ty
    && sz === tz
    && sourceVolume.affine.every((v, i) => Math.abs(v - targetHeader.affine[i]) < 1e-4);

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

export function buildPetMovingMask(decoded, threshold = 0.15) {
  const [nx, ny, nz] = decoded.dims;
  const nvox = nx * ny * nz;
  let maxVal = -Infinity;
  for (let i = 0; i < nvox; i += 1) {
    const v = decoded.data[i];
    if (Number.isFinite(v) && v > maxVal) maxVal = v;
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
